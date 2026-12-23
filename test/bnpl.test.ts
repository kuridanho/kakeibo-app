import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { recordDuePayments } from "../src/lib/reports";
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

// 後払い(Paidy、カードの定額払い)は、計算は借入と同じで、合計を借入と分ける
describe("後払い", () => {
  it("残高を借入と分けて合計し、実質残高からは両方を差し引く。毎月の支払いは借入と同じく記録する", async () => {
    const bank = (await api("POST", "/api/accounts", { name: "普通預金", type: "asset", kind: "bank" })).id;
    const loan = (await api("POST", "/api/accounts", { name: "奨学金", type: "liability", kind: "loan" })).id;
    const paidy = (await api("POST", "/api/accounts", {
      name: "Paidy", type: "liability", kind: "bnpl", payment_day: 27, payment_account_id: bank, payment_amount: 3605, annual_rate: 0,
    })).id;
    await api("POST", "/api/opening", { date: "2026-10-01", balances: [
      { account_id: bank, amount: 100000 }, { account_id: loan, amount: 30000 }, { account_id: paidy, amount: 10815 }] });
    let b = await api("GET", "/api/balances");
    expect(b.loan_due).toBe(30000);
    expect(b.bnpl_due).toBe(10815);
    expect(b.available_cash).toBe(100000 - 30000 - 10815);
    expect(b.net_assets).toBe(100000 - 30000 - 10815);
    expect(b.loan_dues.find((x: { account_id: number }) => x.account_id === paidy)).toMatchObject({ kind: "bnpl", amount: 10815 });

    await recordDuePayments(testEnv.DB, "2026-10-27");
    const es = await api<any[]>("GET", `/api/entries?account_id=${paidy}`);
    const paid = es.find((e) => e.auto_key === `payment:${paidy}:2026-10`);
    expect(paid.payee).toBe("Paidy 支払い");
    b = await api("GET", "/api/balances");
    expect(b.bnpl_due).toBe(10815 - 3605);
    expect(b.accounts.find((a: { id: number }) => a.id === bank).balance).toBe(100000 - 3605);
  });
});
