import { describe, expect, it } from "vitest";
import { prepareRequest } from "../agent/intake";

describe("prepareRequest", () => {
  it("lists what must be known before booking movie seats", () => {
    const r = prepareRequest("book me seats for a movie");
    expect(r.kind).toBe("movie or event tickets");
    expect(r.required).toEqual(["which title or event", "which city or venue", "which day and time"]);
    expect(r.preferences).toEqual(["how many seats", "where to sit"]);
    expect(r.lookup).toBe(false);
  });

  it("asks nothing for a plain lookup", () => {
    const r = prepareRequest("check if back row seats are free for Dooms in San Francisco");
    expect(r.lookup).toBe(true);
    expect(r.required).toEqual([]);
  });

  it("treats a question that also commits as a chore, not a lookup", () => {
    expect(prepareRequest("can you pay my electricity bill").lookup).toBe(false);
  });

  it("points at remembered items that may already answer the list", () => {
    const r = prepareRequest("book movie tickets for Friday", [
      { kind: "preference", key: "movie seats", value: "back row, aisle", updatedAt: "" },
      { kind: "preference", key: "coffee", value: "oat flat white", updatedAt: "" },
    ]);
    expect(r.fromMemory).toEqual(["movie seats: back row, aisle"]);
  });

  it("picks the specific kind over the general one", () => {
    expect(prepareRequest("cancel my gym membership bill").kind).toBe("cancel something");
    expect(prepareRequest("register me for the YC hackathon").kind).toBe("register for an event");
    expect(prepareRequest("pay my rent").kind).toBe("pay a bill");
  });
});
