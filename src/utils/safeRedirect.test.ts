import { safeRedirect } from "./safeRedirect";

describe("safeRedirect", () => {
  it("keeps same-site paths", () => {
    expect(safeRedirect("/settings")).toBe("/settings");
    expect(safeRedirect("/CueInput/abc?x=1")).toBe("/CueInput/abc?x=1");
  });

  it("falls back for empty values", () => {
    expect(safeRedirect(null)).toBe("/HomePage");
    expect(safeRedirect("", "/x")).toBe("/x");
  });

  it.each(["//evil.com", "/\\evil.com", "https://evil.com", "javascript:alert(1)", "evil.com", "settings"])(
    "rejects %s",
    (v) => expect(safeRedirect(v)).toBe("/HomePage"),
  );
});
