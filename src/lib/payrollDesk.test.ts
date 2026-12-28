import { describe, expect, it } from "vitest";
import { approverFor, makesPart, submitNote } from "@/lib/payrollDesk";

describe("submitNote", () => {
  it("names the lead first when there is one", () => {
    expect(submitNote({ edit: false, approver: "lead" })).toBe(
      "Generates your invoice PDF and sends it to your department lead. Finance pays once they approve.",
    );
    expect(submitNote({ edit: true, approver: "lead" })).toBe(
      "Rebuilds your invoice PDF and sends it to your department lead again.",
    );
  });

  it("names finance when nobody has to approve it", () => {
    expect(submitNote({ edit: false, approver: null })).toBe(
      "Generates your invoice PDF and sends it to finance for payment.",
    );
    expect(submitNote({ edit: true, approver: null })).toBe(
      "Rebuilds your invoice PDF and tells finance it changed.",
    );
  });

  it("sends a split request to each lead when at least one part has one", () => {
    const parts = [{ approver: null }, { approver: "lead" }] as const;
    expect(submitNote({ edit: false, parts })).toBe(
      "Generates your invoice PDF and sends each part to that department's lead. Finance pays once they approve.",
    );
    expect(submitNote({ edit: true, parts })).toBe(
      "Rebuilds your invoice PDF and sends each part to that department's lead again.",
    );
  });

  it("sends a split request with no lead on any part to finance", () => {
    const parts = [{ approver: null }, { approver: null }];
    expect(submitNote({ edit: false, parts })).toBe(
      "Generates your invoice PDF and sends it to finance for payment.",
    );
    expect(submitNote({ edit: true, parts })).toBe(
      "Rebuilds your invoice PDF and tells finance it changed.",
    );
  });
});

describe("a lead who approves their own request", () => {
  const file = "Generates your invoice PDF. You approve it yourself on your lead desk, then finance pays.";
  const edit = "Rebuilds your invoice PDF. You approve it again on your lead desk.";

  it("is told so when they are the only approver", () => {
    expect(approverFor("me", ["me"])).toBe("self");
    expect(submitNote({ edit: false, approver: "self" })).toBe(file);
    expect(submitNote({ edit: true, approver: "self" })).toBe(edit);
  });

  it("is told so on a split request nobody else approves", () => {
    const parts = [{ approver: "self" }, { approver: null }] as const;
    expect(submitNote({ edit: false, parts })).toBe(file);
    expect(submitNote({ edit: true, parts })).toBe(edit);
  });

  it("gets the ordinary sentence when another lead approves too", () => {
    expect(approverFor("me", ["me", "other"])).toBe("lead");
    expect(submitNote({ edit: false, approver: approverFor("me", ["me", "other"]) })).toBe(
      "Generates your invoice PDF and sends it to your department lead. Finance pays once they approve.",
    );
    expect(submitNote({ edit: false, parts: [{ approver: "self" }, { approver: "lead" }] })).toBe(
      "Generates your invoice PDF and sends each part to that department's lead. Finance pays once they approve.",
    );
  });

  it("has nobody when the list is empty", () => {
    expect(approverFor("me", [])).toBeNull();
  });
});

describe("makesPart", () => {
  const nothing = { salary: 0, carriesLedger: false, carriesHours: false };

  it("drops a department that pays nothing and carries nothing", () => {
    expect(makesPart(nothing)).toBe(false);
  });

  it("keeps one that pays, carries the ledger or carries the hours", () => {
    expect(makesPart({ ...nothing, salary: 1 })).toBe(true);
    expect(makesPart({ ...nothing, carriesLedger: true })).toBe(true);
    expect(makesPart({ ...nothing, carriesHours: true })).toBe(true);
  });

  it("counts a salary box that is still empty", () => {
    expect(makesPart({ ...nothing, salary: null })).toBe(true);
  });
});
