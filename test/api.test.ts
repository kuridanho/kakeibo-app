import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { daily, recordDuePayments } from "../src/lib/reports";
import { recordRecurring } from "../src/lib/recurring";
import type { Env } from "../src/types";

const testEnv = env as unknown as Env;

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

async function category(name: string): Promise<number> {
  const all = await api<any[]>("GET", "/api/accounts");
  return all.find((a) => a.name === name && (a.type === "expense" || a.type === "income")).id;
}

let bank: number, wallet: number, suica: number, card: number, rentCard: number, fund: number, loan: number;

beforeAll(async () => {
  bank = (await api("POST", "/api/accounts", { name: "普通預金", type: "asset", kind: "bank" })).id;
  wallet = (await api("POST", "/api/accounts", { name: "財布", type: "asset", kind: "cash", check_interval_days: 14 })).id;
  suica = (await api("POST", "/api/accounts", { name: "Suica", type: "asset", kind: "emoney" })).id;
  card = (await api("POST", "/api/accounts", {
    name: "三井住友カード", type: "liability", kind: "card", closing_day: 15, payment_day: 10, payment_account_id: bank,
  })).id;
  rentCard = (await api("POST", "/api/accounts", {
    name: "家賃カード", type: "liability", kind: "card", closing_day: 31, payment_day: 27, payment_account_id: bank, statement_import: 0,
  })).id;
  fund = (await api("POST", "/api/accounts", { name: "オルカン", type: "asset", kind: "investment" })).id;
  loan = (await api("POST", "/api/accounts", {
    name: "奨学金", type: "liability", kind: "loan", payment_day: 27, payment_account_id: bank, payment_amount: 15000,
  })).id;
});

describe("開始残高と使えるお金", () => {
  it("分かる残高だけを入れて始められ、カードの未払いと次の返済を差し引く", async () => {
    await api("POST", "/api/opening", {
      date: "2026-10-01",
      balances: [
        { account_id: bank, amount: 300000 },
        { account_id: wallet, amount: 12000 },
        { account_id: card, amount: 40000 },
        { account_id: loan, amount: 900000 },
        { account_id: fund, amount: 500000 },
      ],
    });
    const b = await api("GET", "/api/balances");
    expect(b.liquid_total).toBe(312000);
    expect(b.card_unpaid).toBe(40000);
    expect(b.loan_due).toBe(900000);
    expect(b.available_cash).toBe(312000 - 40000 - 900000);
    expect(b.net_assets).toBe(312000 + 500000 - 40000 - 900000);
    // ホームで開く内訳。カードは請求月ごと、借入は次回の返済日と額
    expect(b.card_dues.reduce((t: number, x: { amount: number }) => t + x.amount, 0)).toBe(40000);
    expect(b.card_dues.every((x: { account_id: number }) => x.account_id === card)).toBe(true);
    expect(b.loan_dues).toEqual([{ account_id: loan, kind: "loan", name: "奨学金", date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), amount: 900000 }]);
    expect(b.non_liquid_total).toBe(500000);
    expect(b.net_worth).toBe(312000 + 500000 - 40000 - 900000);

    // 入れ直すと置き換わる
    await api("POST", "/api/opening", { date: "2026-10-01", balances: [{ account_id: wallet, amount: 10000 }] });
    const b2 = await api("GET", "/api/balances");
    expect(b2.liquid_total).toBe(310000);
  });
});

describe("取引", () => {
  it("カード払いは仮の取引になり、請求月が決まる。家賃カードは仮にしない", async () => {
    const dining = await category("外食");
    const { id } = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-10-20", amount: 1200, from_account_id: card, category_id: dining, payee: "ドトール",
    });
    const e = await api("GET", `/api/entries/${id}`);
    expect(e.provisional).toBe(1);
    expect(e.billing_month).toBe("2026-12");
    expect(e.user_id).toBe("me@example.com");

    const other = await category("その他");
    const rent = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-10-01", amount: 80000, from_account_id: rentCard, category_id: other, payee: "家賃",
    });
    expect((await api("GET", `/api/entries/${rent.id}`)).provisional).toBe(0);
  });

  it("カテゴリを空にするとキーワード表かAIで決まり、直すと次から同じカテゴリになる", async () => {
    const { id, category_source } = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-10-21", amount: 500, from_account_id: wallet, payee: "ローソン 仙台駅前店",
    });
    // テストではAIを使わないので、キーワード表で決まる
    expect(category_source).toBe("keyword");
    const daily = await category("食料品");
    await api("PUT", `/api/entries/${id}`, {
      kind: "expense", date: "2026-10-21", amount: 500, from_account_id: wallet, payee: "ローソン 仙台駅前店", category_id: daily,
    });
    const again = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-10-22", amount: 300, from_account_id: wallet, payee: "ローソン 仙台駅前店",
    });
    expect(again.category_source).toBe("rule");
    expect(again.category_id).toBe(daily);
  });

  it("借方と貸方が合わない仕訳は作れない", async () => {
    await expect(api("POST", "/api/entries", { kind: "expense", date: "2026-10-21", amount: 0, from_account_id: wallet }))
      .rejects.toThrow("400");
  });
});

describe("カード明細の取り込み", () => {
  const csv = [
    "テスト　様,6900-11**-****-****,三井住友カードＶＩＳＡ",
    "2026/10/20,ドトールコーヒー,1200,１,１,1200,",
    "2026/10/22,ＮＥＴＦＬＩＸ,1590,１,１,1590,",
    "2026/10/25,モバイルＳｕｉｃａ,3000,１,１,3000,",
    ",,,,,5790,",
  ].join("\n");

  it("仮の取引と照合し、知らない請求は新しい取引に、チャージは振替にする", async () => {
    const preview = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2026-12", text: csv });
    expect(preview.declared_total).toBe(5790);
    expect(preview.rows.map((r: any) => r.status)).toEqual(["matched", "new", "new"]);
    expect(preview.rows[2].charge_account_id).toBe(suica);
    expect(preview.rows[1].category_id).toBe(await category("サブスク"));

    const r = await api("POST", "/api/statements/commit", { account_id: card, billing_month: "2026-12", text: csv });
    expect(r).toMatchObject({ linked: 1, created: 2, duplicate: 0 });

    const entries = await api<any[]>("GET", `/api/entries?account_id=${card}`);
    // 手入力の日本語の店名を残し、明細の利用先はメモに回す
    const linked = entries.find((e) => e.payee === "ドトール");
    expect(linked.provisional).toBe(0);
    expect(linked.source).toBe("statement");
    expect(linked.memo).toContain("明細の利用先：ドトールコーヒー");

    // 2回目は重複として何もしない
    const again = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2026-12", text: csv });
    expect(again.rows.every((x: any) => x.status === "duplicate")).toBe(true);

    const b = await api("GET", "/api/balances");
    expect(b.accounts.find((a: any) => a.id === suica).balance).toBe(3000);
  });

  it("候補が複数ある行は選ぶまで取り込めない", async () => {
    const other = await category("その他");
    for (const d of ["2026-11-01", "2026-11-02"]) {
      await api("POST", "/api/entries", { kind: "expense", date: d, amount: 999, from_account_id: card, category_id: other, payee: "店" });
    }
    const text = "様,1,三井住友カード\n2026/11/02,どこかの店,999,１,１,999,\n";
    const p = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2027-01", text });
    expect(p.rows[0].status).toBe("choose");
    expect(p.rows[0].candidates).toHaveLength(2);
    await expect(api("POST", "/api/statements/commit", { account_id: card, billing_month: "2027-01", text })).rejects.toThrow("400");
    const r = await api("POST", "/api/statements/commit", {
      account_id: card, billing_month: "2027-01", text, choices: { 0: { link: p.rows[0].candidates[1].entry_id } },
    });
    expect(r.linked).toBe(1);
  });

  it("確定前の明細を取り込んだあとの確定後の明細は、書き方が違っても重複にする", async () => {
    const before = [
      "2027/01/05,ミニストップ  仙台薬師堂駅前店,ご本人,1回払い,,'27/03,589,589,,,,,",
      "2027/01/05,ミニストップ  仙台薬師堂駅前店,ご本人,1回払い,,'27/03,589,589,,,,,",
      "2027/01/15,ＵＢＥＲ  ＊ＥＡＴＳ  ＨＥＬＰ．ＵＢＥＲ,ご本人,1回払い,,'27/03,1996,,,1996.00,JPY,1.0000,01/16",
    ].join("\n");
    await api("POST", "/api/statements/commit", { account_id: card, billing_month: "2027-03", text: before });
    const after = [
      "本田　理空　様,4980-03**-****-****,三井住友カード",
      "2027/01/05,ミニストップ　仙台薬師堂駅前店,589,１,１,589,",
      "2027/01/05,ミニストップ　仙台薬師堂駅前店,589,１,１,589,",
      "2027/01/15,UBER *EATS HELP.UBER.COM (AMSTERDAM ),1996,１,１,1996,1996.00　JPY　1.0000　01 16",
      "2027/01/20,ローソン,203,１,１,203,",
      ",,,,,3377,",
    ].join("\n");
    const p = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2027-03", text: after });
    expect(p.rows.map((r: any) => r.status)).toEqual(["duplicate", "duplicate", "duplicate", "new"]);
  });

  it("手入力した分割払いは利用額で照合し、その月の支払額に置き換える", async () => {
    const shop = await category("買い物");
    const manual = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-12-20", amount: 60000, from_account_id: card, category_id: shop, payee: "ヨドバシ", memo: "掃除機",
    });
    const text = "様,1,三井住友カード\n2026/12/20,ヨドバシカメラ,60000,３,１,20000,\n";
    const p = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2027-02", text });
    expect(p.rows[0].status).toBe("matched");
    expect(p.rows[0].match_entry_id).toBe(manual.id);
    await api("POST", "/api/statements/commit", { account_id: card, billing_month: "2027-02", text });
    const e = await api("GET", `/api/entries/${manual.id}`);
    expect(e.provisional).toBe(0);
    // その月の支払額はカードの請求に移すだけで、利用額の全額は購入の取引で12月の支出になる
    expect(e.lines.find((l: any) => l.amount < 0)).toMatchObject({ account_id: card, amount: -20000 });
    expect(e.lines.find((l: any) => l.type === "expense")).toBeUndefined();
    const purchase = await api("GET", `/api/entries/${(await api<any[]>("GET", "/api/entries?q=ヨドバシ")).find((x) => x.auto_key?.endsWith(":purchase")).id}`);
    expect(purchase).toMatchObject({ date: "2026-12-20", installment: { number: 0, count: 3 } });
    expect(purchase.lines.find((l: any) => l.type === "expense")).toMatchObject({ account_id: shop, amount: 60000 });
    expect(e.memo).toContain("掃除機");
    expect(e.memo).toContain("分割 1/3回");
  });
});

describe("カテゴリの統合", () => {
  it("過去の取引と学んだ対応が統合先に移り、まとめとの差に理由が出る", async () => {
    const created = await api("POST", "/api/accounts", { name: "カフェ", type: "expense" });
    await api("POST", "/api/entries", {
      kind: "expense", date: "2026-09-10", amount: 700, from_account_id: wallet, category_id: created.id, payee: "スタバ",
    });
    await api("POST", "/api/reports/2026-09");
    const dining = await category("外食");
    await api("POST", `/api/categories/${created.id}/merge`, { into: dining });

    const s = await api("GET", "/api/summary/month?month=2026-09");
    const row = s.categories.find((c: any) => c.id === dining);
    expect(row.amount).toBe(700);
    expect(row.changed).toBe(700);
    expect(s.changes.some((c: any) => c.summary.includes("統合"))).toBe(true);
    expect(s.expense).toBe(s.report.expense);
  });
});

describe("立て替え", () => {
  it("回収した分だけ食事をした月の支出が減る", async () => {
    const dining = await category("外食");
    const { id } = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-08-24", amount: 12000, from_account_id: wallet, category_id: dining, payee: "焼肉", advance: true,
    });
    await api("POST", `/api/entries/${id}/recoveries`, { date: "2026-09-02", account_id: bank, amount: 4000, counterparty: "A" });
    await api("POST", `/api/entries/${id}/recoveries`, { date: "2026-09-05", account_id: bank, amount: 4000 });
    const adv = (await api<any[]>("GET", "/api/advances")).find((a) => a.id === id);
    expect(adv.remaining).toBe(4000);
    const aug = await api("GET", "/api/summary/month?month=2026-08");
    expect(aug.categories.find((c: any) => c.id === dining).amount).toBe(4000);
    await api("POST", `/api/entries/${id}/settle`, {});
    expect((await api<any[]>("GET", "/api/advances")).some((a) => a.id === id)).toBe(false);
  });
});

describe("棚卸し", () => {
  it("差額を使途不明に、投資は評価損益にする", async () => {
    const r = await api("POST", "/api/balance-checks", { account_id: wallet, date: "2026-10-28", actual: 8000, adjust: true });
    expect(r.diff).toBe(8000 - r.book);
    const b = await api("GET", "/api/balances");
    expect(b.accounts.find((a: any) => a.id === wallet).balance).toBe(8000);

    await api("POST", "/api/balance-checks", { account_id: fund, date: "2026-10-28", actual: 520000, adjust: true });
    const oct = await api("GET", "/api/summary/month?month=2026-10");
    expect(oct.categories.some((c: any) => c.name === "評価損益")).toBe(false);
    const b2 = await api("GET", "/api/balances");
    expect(b2.non_liquid_total).toBe(520000);
  });
});

describe("集計の年と自動の処理", () => {
  it("4月始まりに切り替えられる", async () => {
    await api("PUT", "/api/settings", { year_start_month: 4 });
    const y = await api("GET", "/api/summary/year?year=2026");
    expect(y.months[0].month).toBe("2026-04");
    expect(y.months[11].month).toBe("2027-03");
    await api("PUT", "/api/settings", { year_start_month: 1 });
  });

  it("引き落とし日にカードと借入の引き落としを一度だけ記録する", async () => {
    const before = await api("GET", "/api/balances");
    const bankBefore = before.accounts.find((a: any) => a.id === bank).balance;
    const created = await recordDuePayments(testEnv.DB, "2026-12-10");
    expect(created).toHaveLength(1);
    expect(await recordDuePayments(testEnv.DB, "2026-12-11")).toHaveLength(0);
    const after = await api("GET", "/api/balances");
    // 12月請求は明細を取り込んだので、明細の5790円が落ちる。照合していない11/1の仮の取引999円はカードの未払いに残る
    expect(after.accounts.find((a: any) => a.id === bank).balance).toBe(bankBefore - 5790);
    expect(after.accounts.find((a: any) => a.id === card).balance).toBe(before.accounts.find((a: any) => a.id === card).balance - 5790);
    // 利用した時点で使えるお金は減っているので、引き落としでは動かない
    expect(after.available_cash).toBe(before.available_cash);

    // 2026/12/27 は日曜なので、翌営業日の12/28に落ちる
    expect(await recordDuePayments(testEnv.DB, "2026-12-27")).toHaveLength(0);
    // 家賃カードの10/1の利用は11月請求なので、落ちるのは奨学金の返済だけ
    const loanPaid = await recordDuePayments(testEnv.DB, "2026-12-28");
    expect(loanPaid).toHaveLength(1);
    const b = await api("GET", "/api/balances");
    expect(b.accounts.find((a: any) => a.id === loan).balance).toBe(900000 - 15000);
  });

  it("毎日の処理で前月のまとめを作る", async () => {
    await daily(testEnv, new Date("2026-11-01T00:00:00Z"));
    const s = await api("GET", "/api/summary/month?month=2026-10");
    expect(s.report).not.toBeNull();
  });

  it("レシートの品目ごとにカテゴリを分けて記録し、品目の対応を覚える", async () => {
    const food = await category("食料品");
    const shop = await category("買い物");
    const r = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-10-20", amount: 1200, payee: "スーパー", from_account_id: wallet,
      items: [{ name: "牛乳", amount: 250, category_id: food }, { name: "卵", amount: 300, category_id: food }, { name: "電池", amount: 650, category_id: shop }],
    });
    const e = await api("GET", `/api/entries/${r.id}`);
    const byCat = Object.fromEntries(e.lines.filter((l: any) => l.type === "expense").map((l: any) => [l.account_id, l.amount]));
    expect(byCat).toEqual({ [food]: 550, [shop]: 650 });
    const rules = await api<any[]>("GET", "/api/rules");
    expect(rules.some((x) => x.pattern === "ITEM:牛乳" && x.account_id === food)).toBe(true);
    await expect(api("POST", "/api/entries", {
      kind: "expense", date: "2026-10-20", amount: 1000, from_account_id: wallet, items: [{ name: "牛乳", amount: 250, category_id: food }],
    })).rejects.toThrow("一致しません");
  });

  it("収入の受け取り先にカードは選べない", async () => {
    await expect(api("POST", "/api/entries", {
      kind: "income", date: "2026-10-20", amount: 100, to_account_id: card, category_id: await category("その他の収入"),
    })).rejects.toThrow("入金先");
  });

  it("支払方法に出すかどうかの初期値と、並べ替え", async () => {
    const all = await api<any[]>("GET", "/api/accounts");
    const get = (id: number) => all.find((a) => a.id === id);
    expect(get(wallet).pay_method).toBe(1);
    expect(get(card).pay_method).toBe(1);
    expect(get(fund).pay_method).toBe(0);
    expect(get(loan).pay_method).toBe(0);
    await api("POST", "/api/accounts/order", { ids: [suica, wallet, bank] });
    const after = (await api<any[]>("GET", "/api/accounts")).filter((a) => [suica, wallet, bank].includes(a.id)).map((a) => a.id);
    expect(after).toEqual([suica, wallet, bank]);
  });
});

describe("繰り返し", () => {
  it("決まった日に一度だけ記録し、休みなら翌営業日にずらす", async () => {
    // 登録したときにも今日までの回を記録するので、先の日付で確かめる
    const salary = await category("給与");
    await api("POST", "/api/recurring", {
      kind: "income", amount: 250000, day: 25, first_date: "2030-11-25", to_account_id: bank, category_id: salary, payee: "給与",
    });
    expect(await recordRecurring(testEnv.DB, "2030-11-24")).toHaveLength(0);
    expect(await recordRecurring(testEnv.DB, "2030-11-25")).toHaveLength(1);
    expect(await recordRecurring(testEnv.DB, "2030-11-26")).toHaveLength(0);

    // 記録した回はホームの確認することに出し、保存すると確認済みになる
    const due = (await api<any>("GET", "/api/counts")).unconfirmed;
    const made = due[0]?.id;
    expect(due).toEqual([{ id: expect.any(Number), date: "2030-11-25", kind: "income", payee: "給与", amount: 250000 }]);
    await api("PUT", `/api/entries/${made}`, {
      kind: "income", date: "2030-11-25", amount: 248000, to_account_id: bank, category_id: salary, payee: "給与",
    });
    expect((await api<any>("GET", "/api/counts")).unconfirmed).toEqual([]);

    // 2027/1/10 は日曜、1/11 は成人の日なので 1/12 に記録する
    const r = await api("POST", "/api/recurring", {
      kind: "expense", amount: 12000, every: "year", day: 10, first_date: "2027-01-10",
      from_account_id: bank, category_id: await category("その他"), payee: "保険",
    });
    // 前月の回は、休みで今月にずれたときだけ拾うので、12/25 の給与はここでは記録しない
    expect(await recordRecurring(testEnv.DB, "2027-01-11")).toHaveLength(0);
    expect(await recordRecurring(testEnv.DB, "2027-01-12")).toHaveLength(1);
    const list = await api<any[]>("GET", "/api/entries?q=保険");
    expect(list[0].date).toBe("2027-01-12");
    await api("DELETE", `/api/recurring/${r.id}`);
    expect((await api<any[]>("GET", "/api/entries?q=保険"))).toHaveLength(1);
  });

  it("記録できない中身は登録できない", async () => {
    await expect(api("POST", "/api/recurring", { kind: "income", amount: 100, day: 1, first_date: "2026-11-01", to_account_id: card })).rejects.toThrow("400");
  });
});

describe("認証", () => {
  it("Cloudflare Access のヘッダーが無ければ API を通さない", async () => {
    const res = await app.request("/api/accounts", {}, testEnv);
    expect(res.status).toBe(401);
    // 監視用の health だけは認証なしで返す
    expect((await app.request("/api/health", {}, testEnv)).status).toBe(200);
  });
});

describe("入力の検証", () => {
  it("limit と口座の日付に変な値を入れられない", async () => {
    await expect(api("GET", "/api/entries?limit=abc")).rejects.toThrow("400");
    await expect(api("GET", "/api/entries?limit=0")).rejects.toThrow("400");
    await expect(api("PATCH", `/api/accounts/${card}`, { closing_day: 99 })).rejects.toThrow("400");
  });
});

describe("明細の取り込みに失敗したとき", () => {
  it("結びつけ先がもう明細と結びついていれば、明細も仕訳も残さない", async () => {
    const confirmed = (await api<any[]>("GET", `/api/entries?account_id=${card}`)).find((e) => e.statement_key);
    expect(confirmed).toBeTruthy();
    const text = "様,1,三井住友カード\n2027/04/01,テスト商店,500,１,１,500,\n";
    const importsBefore = await api<any[]>("GET", "/api/statements");
    const entriesBefore = await api<any[]>("GET", `/api/entries?account_id=${card}`);

    await expect(api("POST", "/api/statements/commit", {
      account_id: card, billing_month: "2027-06", text, choices: { 0: { link: confirmed.id } },
    })).rejects.toThrow("すでに明細と照合済み");

    // 失敗した取り込みは、明細の記録も仕訳も残さない
    expect(await api<any[]>("GET", "/api/statements")).toHaveLength(importsBefore.length);
    expect(await api<any[]>("GET", `/api/entries?account_id=${card}`)).toHaveLength(entriesBefore.length);
  });
});

describe("同じ額の明細が2行あるとき", () => {
  it("1つの仮の取引を2行に自動で結びつけない", async () => {
    const dining = await category("外食");
    await api("POST", "/api/entries", {
      kind: "expense", date: "2027-05-05", amount: 800, from_account_id: card, category_id: dining, payee: "ドトール",
    });
    const text = "様,1,三井住友カード\n2027/05/05,ドトールコーヒー,800,１,１,800,\n2027/05/05,ドトールコーヒー,800,１,１,800,\n";
    const p = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2027-07", text });
    expect(p.rows.map((r: any) => r.status)).toEqual(["matched", "new"]);

    const r = await api("POST", "/api/statements/commit", {
      account_id: card, billing_month: "2027-07", text, choices: { 1: { link: "new", category_id: dining } },
    });
    expect(r).toMatchObject({ linked: 1, created: 1, duplicate: 0 });
  });
});

describe("品目ごとに分けた立て替え", () => {
  it("回収した額を元の割合で分け、残りを超えては受け取れない", async () => {
    const food = await category("食料品");
    const dining = await category("外食");
    const { id } = await api("POST", "/api/entries", {
      kind: "expense", date: "2026-07-10", amount: 3000, from_account_id: wallet, payee: "スーパー", advance: true,
      items: [{ category_id: food, amount: 2000 }, { category_id: dining, amount: 1000 }],
    });
    await api("POST", `/api/entries/${id}/recoveries`, { date: "2026-07-20", account_id: bank, amount: 1500 });

    const jul = await api("GET", "/api/summary/month?month=2026-07");
    expect(jul.categories.find((c: any) => c.id === food).amount).toBe(1000);
    expect(jul.categories.find((c: any) => c.id === dining).amount).toBe(500);
    expect((await api<any[]>("GET", "/api/advances?all=1")).find((a) => a.id === id).remaining).toBe(1500);
    await expect(api("POST", `/api/entries/${id}/recoveries`, { amount: 2000, account_id: bank })).rejects.toThrow("超えています");
  });
});

describe("明細の行を既存の取引から選ぶ", () => {
  it("ほかの支払方法で入れた支出にも結びつけられ、支払方法をカードに替える", async () => {
    const dining = await category("外食");
    const cash = await api("POST", "/api/entries", {
      kind: "expense", date: "2029-03-05", amount: 1500, from_account_id: wallet, category_id: dining, payee: "定食屋",
    });
    const text = "様,1,三井住友カード\n2029/03/05,ＴＥＩＳＨＯＫＵ,1500,１,１,1500,\n";
    const p = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2029-05", text });
    // 現金の取引は自動では候補にしない。利用者が選ぶまで新しい取引のまま
    expect(p.rows[0].status).toBe("new");

    const linkable = await api<any[]>("GET", "/api/statements/linkable?date=2029-03-05");
    expect(linkable[0]).toMatchObject({ entry_id: cash.id, amount: 1500, paid_with: "財布" });

    const r = await api("POST", "/api/statements/commit", {
      account_id: card, billing_month: "2029-05", text, choices: { 0: { link: cash.id } },
    });
    expect(r).toMatchObject({ linked: 1, created: 0 });
    const e = await api("GET", `/api/entries/${cash.id}`);
    expect(e.lines.map((l: any) => [l.account_id, l.amount]).sort()).toEqual([[card, -1500], [dining, 1500]].sort());
    expect(e.memo).toContain("入力時の支払方法：財布");
    // 結びつけた取引はもう選べない
    expect((await api<any[]>("GET", "/api/statements/linkable?date=2029-03-05")).some((x) => x.entry_id === cash.id)).toBe(false);
  });

  it("選んだ結びつきを覚え、次の明細では金額が違っても結びつける", async () => {
    const subs = await category("サブスク");
    const first = await api("POST", "/api/entries", {
      kind: "expense", date: "2029-04-19", amount: 3773, from_account_id: card, category_id: subs, payee: "Claude Pro",
    });
    const text1 = "様,1,三井住友カード\n2029/04/19,ANTHROPIC* CLAUDE SU,3612,１,１,3612,\n";
    const p1 = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2029-06", text: text1 });
    expect(p1.rows[0].status).toBe("new");
    expect(p1.leftovers.map((c: any) => c.entry_id)).toContain(first.id);
    expect(p1.provisional.map((c: any) => c.entry_id)).toContain(first.id);
    await api("POST", "/api/statements/commit", {
      account_id: card, billing_month: "2029-06", text: text1, choices: { 0: { link: first.id } },
    });
    expect((await api("GET", `/api/entries/${first.id}`)).lines.find((l: any) => l.account_id === subs).amount).toBe(3612);

    const second = await api("POST", "/api/entries", {
      kind: "expense", date: "2029-05-19", amount: 3773, from_account_id: card, category_id: subs, payee: "Claude Pro",
    });
    const text2 = "様,1,三井住友カード\n2029/05/19,ANTHROPIC* CLAUDE SU,3650,１,１,3650,\n";
    const p2 = await api("POST", "/api/statements/preview", { account_id: card, billing_month: "2029-07", text: text2 });
    expect(p2.rows[0]).toMatchObject({ status: "matched", match_entry_id: second.id });
  });
});
