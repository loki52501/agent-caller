import { describe, expect, it } from "vitest";
import { vaultEntry } from "@/lib/agent/doer/login";

const vault = {
  sites: {
    beg: { url: "http://beg.example", username: "u", password: "p" },
    bf_home: { url: "http://bayfiber.example", username: "u", password: "p" },
    bf_biz: { url: "http://business.bayfiber.example", username: "u", password: "p" },
  },
} as never;
const siteUrls = { "bay fiber": "http://bayfiber.example/", "bay electric & gas": "http://beg.example/" };

describe("vaultEntry", () => {
  it("finds a login stored under a short key by the site's name, host or squashed name", () => {
    expect(vaultEntry({ vault, siteUrls }, "Bay Fiber")).toBe((vault as any).sites.bf_home);
    expect(vaultEntry({ vault, siteUrls }, "bayfiber")).toBe((vault as any).sites.bf_home);
    expect(vaultEntry({ vault }, "bayfiber.example")).toBe((vault as any).sites.bf_home);
    expect(vaultEntry({ vault, siteUrls }, "bay electric & gas")).toBe((vault as any).sites.beg);
    expect(vaultEntry({ vault }, "business.bayfiber.example")).toBe((vault as any).sites.bf_biz);
  });
  it("finds nothing for an unknown site", () => {
    expect(vaultEntry({ vault, siteUrls }, "safehome")).toBeUndefined();
  });
});
