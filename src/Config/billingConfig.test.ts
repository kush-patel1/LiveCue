import fs from "fs";
import path from "path";
import { PLAN_LIMITS } from "./planLimits";
import { buildCheckoutUrl, PAYMENT_LINKS, PURCHASABLE } from "./stripeLinks";

describe("checkout links", () => {
  it("attach the Firebase uid so the webhook can find the buyer", () => {
    const url = new URL(buildCheckoutUrl("pro_monthly", "uid123", "a@b.com")!);
    expect(url.origin + url.pathname).toBe(PAYMENT_LINKS.pro_monthly);
    expect(url.searchParams.get("client_reference_id")).toBe("uid123");
    expect(url.searchParams.get("prefilled_email")).toBe("a@b.com");
  });

  it("refuse to build a link without a uid", () => {
    expect(buildCheckoutUrl("pro_monthly", "")).toBeNull();
  });

  it("only sell plans that have a live https link", () => {
    for (const key of PURCHASABLE) expect(PAYMENT_LINKS[key]).toMatch(/^https:\/\/buy\.stripe\.com\//);
  });
});

describe("free plan limits", () => {
  // The server enforces the same caps in functions/src/planLimits.ts. If these
  // drift apart, the app and the server disagree about what free users get.
  const serverSrc = fs.readFileSync(path.join(__dirname, "../../functions/src/planLimits.ts"), "utf8");
  const serverLimit = (name: string, plan: string) => {
    const line = serverSrc.match(new RegExp(`const ${name}[^=]*=\\s*\\{([^}]*)\\}`));
    const m = line?.[1].match(new RegExp(`${plan}:\\s*(-?\\d+)`));
    return m ? Number(m[1]) : undefined;
  };

  it.each(["free", "pro", "team"] as const)("match the server for %s", (plan) => {
    expect(serverLimit("MAX_PROJECTS", plan)).toBe(PLAN_LIMITS[plan].maxProjects);
    expect(serverLimit("MAX_CUES", plan)).toBe(PLAN_LIMITS[plan].maxCues);
  });
});
