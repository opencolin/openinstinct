import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { AUTOFILL_FN, autofillValues, vaultPayloadSchemas } from "../src/lib/vault.js";

function run(markup: string, values: Record<string, string>) {
  const window = new Window();
  window.document.body.innerHTML = markup;
  // happy-dom has no layout; treat every element as visible.
  window.HTMLElement.prototype.getBoundingClientRect = () =>
    ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0, toJSON() {} }) as never;
  const fn = window.eval(`(${AUTOFILL_FN})`) as (v: Record<string, string>) => number;
  const filled = fn(values);
  return { filled, doc: window.document };
}

const val = (doc: Document, sel: string) => (doc.querySelector(sel) as HTMLInputElement).value;

describe("autofill script", () => {
  it("fills a login form and returns only a count", () => {
    const values = autofillValues("login", { identifier: "me@example.com", password: "s3cret!" });
    const { filled, doc } = run(
      `<form><input name="email" type="email"><input type="password" name="pw"></form>`,
      values,
    );
    expect(filled).toBe(2);
    expect(val(doc as never, "[name=email]")).toBe("me@example.com");
    expect(val(doc as never, "[name=pw]")).toBe("s3cret!");
    expect(doc.querySelectorAll("[data-oi-vault]").length).toBe(2);
  });

  it("fills a checkout card form including selects", () => {
    const payload = vaultPayloadSchemas.payment.parse({
      name: "Ada Lovelace",
      number: "4242 4242 4242 4242",
      expMonth: "4",
      expYear: "2031",
      cvc: "123",
      postalCode: "94110",
    });
    const values = autofillValues("payment", payload);
    const { filled, doc } = run(
      `<form>
        <input autocomplete="cc-name" id="n">
        <input name="cardNumber" id="num">
        <select name="exp-month" id="m"><option value="">MM</option><option value="04">04</option></select>
        <select name="exp-year" id="y"><option value="">YY</option><option value="31">31</option></select>
        <input name="cvv" id="c">
        <input name="billingZip" id="z">
      </form>`,
      values,
    );
    expect(filled).toBe(6);
    expect(val(doc as never, "#num")).toBe("4242424242424242");
    expect(val(doc as never, "#m")).toBe("04");
    expect(val(doc as never, "#y")).toBe("31");
    expect(val(doc as never, "#c")).toBe("123");
    expect(val(doc as never, "#z")).toBe("94110");
  });

  it("rejects malformed card payloads", () => {
    expect(() =>
      vaultPayloadSchemas.payment.parse({ name: "x", number: "123", expMonth: "13", expYear: "2031", cvc: "1" }),
    ).toThrow();
  });
});
