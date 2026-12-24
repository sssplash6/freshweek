import { describe, expect, it } from "vitest";
import { gateTo, loginFor, nextOrHome, safeNext } from "@/lib/safe-next";

describe("safeNext", () => {
  it("keeps a path on this site with its query", () => {
    const paths = [
      "/connect/upload/a-_1",
      "/oauth/authorize?client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fx&state=a%2Bb",
      "/meetings/x?p=1~%D0%90",
    ];
    for (const path of paths) expect(safeNext(path)).toBe(path);
  });

  it("refuses anything that leaves the site", () => {
    const bad = [
      "https://evil.example",
      "//evil.example/x",
      "/\\evil.example",
      "/.//evil.example",
      "/a/..//evil.example",
      "/%2e//evil.example",
      "javascript:alert(1)",
      "evil",
      "",
      "/a\nb",
      `/${"x".repeat(4001)}`,
      ["/x"],
      undefined,
      null,
    ];
    for (const next of bad)
      expect(safeNext(next), String(next)).toBeUndefined();
  });

  it("never loops back to sign-in", () => {
    expect(safeNext("/signin?next=/x")).toBeUndefined();
    expect(safeNext("/x/../signin")).toBeUndefined();
    expect(safeNext("/api/auth/signout")).toBeUndefined();
  });
});

describe("where a gate sends somebody", () => {
  it("is where they were going, or the dashboard", () => {
    expect(nextOrHome("/connect")).toBe("/connect");
    for (const next of [undefined, null, "", "//evil.example"]) {
      expect(nextOrHome(next)).toBe("/dashboard");
    }
  });

  it("is carried to the next gate, and left out when there is nothing to say", () => {
    expect(loginFor("/connect?a=1&b=2")).toBe(
      "/signin?next=%2Fconnect%3Fa%3D1%26b%3D2",
    );
    expect(gateTo("/onboarding", "/connect")).toBe(
      "/onboarding?next=%2Fconnect",
    );
    for (const next of [undefined, "/", "/dashboard", "//evil.example"]) {
      expect(gateTo("/pending", next)).toBe("/pending");
    }
  });
});
