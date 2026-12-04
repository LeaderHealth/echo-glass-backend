import { describe, expect, it } from "vitest";
import { greetingFor } from "../src/features/assistant/AssistantPage";
import { thoughtFor } from "../src/features/assistant/Thread";

// Thursday, December 3, 2026, at each hour asked for (local time).
const at = (hour: number, date = 3) => new Date(2026, 11, date, hour, 15);

describe("the greeting over a new chat", () => {
  it("fits the time of day", () => {
    expect(greetingFor(at(1), "Dana", 0)).toBe("Working late, Dana?");
    expect(greetingFor(at(6), "Dana", 0)).toBe("Getting started early, Dana?");
    expect(greetingFor(at(9), "Dana", 0)).toBe("Good morning, Dana");
    expect(greetingFor(at(14), "Dana", 0.99)).toBe("Afternoon, Dana");
    expect(greetingFor(at(18), "Dana", 0.99)).toBe("Wrapping up the day, Dana?");
    expect(greetingFor(at(22), "Dana", 0)).toBe("Working late, Dana?");
  });

  it("knows Monday, Friday and the weekend", () => {
    expect(greetingFor(at(9, 7), "Dana", 0)).toBe("Happy Monday, Dana");
    expect(greetingFor(at(13, 4), "Dana", 0)).toBe("Happy Friday, Dana");
    expect(greetingFor(at(11, 5), "Dana", 0.99)).toBe("Happy Saturday, Dana");
    expect(greetingFor(at(2, 6), "Dana", 0)).toBe("Working late, Dana?");
  });

  it("does without a name", () => {
    expect(greetingFor(at(1), "", 0)).toBe("Working late?");
    expect(greetingFor(at(9), "", 0)).toBe("Good morning");
  });
});

describe("how long it thought", () => {
  it("reads as ChatGPT says it", () => {
    expect(thoughtFor(400)).toBe("Thought for a moment");
    expect(thoughtFor(12_300)).toBe("Thought for 12s");
    expect(thoughtFor(65_000)).toBe("Thought for 1m 5s");
    expect(thoughtFor(120_000)).toBe("Thought for 2m");
  });
});
