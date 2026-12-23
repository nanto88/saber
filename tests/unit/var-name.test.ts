import { describe, expect, it } from "vitest";
import { fieldVarName, freeName, toVarName } from "../../src/flow/var-name";

describe("variables named after the field", () => {
  it("turns a label, name or id into a variable name", () => {
    expect(toVarName("Email address")).toBe("emailAddress");
    expect(toVarName("NIK")).toBe("nik");
    expect(toVarName("Número")).toBe("numero");
    expect(toVarName("user[email]")).toBe("userEmail");
    expect(toVarName("current-password")).toBe("currentPassword");
    expect(toVarName("No. HP")).toBe("noHp");
    expect(toVarName("Address line 2")).toBe("addressLine2");
    expect(toVarName("Nomor Kartu Tanda Penduduk Anda")).toBe("nomorKartuTandaPenduduk"); // at most 4 words
  });

  it("rejects generated ids, reserved and empty names", () => {
    for (const x of [":r1:", "mat-input-12", "a1b2c3d4-0000", "input", "origin", "row", "i", "", "   ", "123"]) expect(toVarName(x), x).toBeNull();
  });

  it("takes the first usable description; never one holding personal data or the typed value", () => {
    expect(fieldVarName([null, "", ":r3:", "email"], "personalData")).toBe("email");
    expect(fieldVarName(["someone@fake-mail.test", "contact"], "personalData")).toBe("contact");
    expect(fieldVarName(["Secret-Pass-1", "pwd"], "password", "Secret-Pass-1")).toBe("pwd");
    expect(fieldVarName([null, ":r1:"], "password")).toBe("password");
  });

  it("freeName adds 2, 3 … when the name is taken", () => {
    const taken = new Set(["email", "email2"]);
    expect(freeName("phone", (n) => taken.has(n))).toBe("phone");
    expect(freeName("email", (n) => taken.has(n))).toBe("email3");
  });
});
