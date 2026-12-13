/**
 * Round 8 (DoS class, found by the adversarial timing table: errors.sanitizeServerMsg on a 1 MB
 * newline run ran past 5 s): the two injection regexes of sanitizeServerMsg were rewritten as
 * linear scans. Differential test — the OLD regexes (verbatim) vs the scans, alone and composed
 * as sanitizeServerMsg applies them — on the shared corpus + 3,000 seeded fragments + 20,000
 * seeded strings over a line-terminator / whitespace / "#" / agent_instruction alphabet
 * (incl. case variants and non-ASCII look-alikes). Zero differences allowed.
 */
import { describe, it, expect } from "vitest";
import { __injectionScans } from "../../src/_core/errors.js";
import { differentialCorpus, fuzzFragments } from "../utils/support/html-corpus.js";

const LT = "\\r\\n\\u2028\\u2029";
const HEADING_OLD = new RegExp(`[${LT}]\\s*#{1,6}\\s`, "g");
const AGENT_OLD = new RegExp(`[${LT}]\\s*agent_instruction\\s*:`, "gi");
const ALPHABET = [
  "\n", "\r", "\r\n", "\u2028", "\u2029", " ", "  ", "\t", "\u00a0", "\u3000", "\ufeff", "\v", "\f",
  "#", "##", "###", "######", "#######", "########", "x", "a b", ":", " :", "\t:",
  "agent_instruction", "AGENT_INSTRUCTION", "Agent_Instruction", "agent_instructio", "gent_instruction",
  "agent_instruction\u212a", "agent_\u0130nstruction", "agent_in\u017ftruction", "agent instruction",
];
const CASES = [...differentialCorpus(0x1e4), ...fuzzFragments(0x1e5, 20_000, 30, ALPHABET)];
const { replaceHeadingInjections, replaceAgentInstructionInjections } = __injectionScans;

describe("round 8: sanitizeServerMsg injection scans == the old regexes", () => {
  const rows: Array<[string, (s: string) => string, (s: string) => string]> = [
    ["heading marker after a line terminator", (s) => s.replace(HEADING_OLD, " "), replaceHeadingInjections],
    ["agent_instruction after a line terminator", (s) => s.replace(AGENT_OLD, " [agent_instruction]:"), replaceAgentInstructionInjections],
    ["both, in sanitizeServerMsg's order", (s) => s.replace(HEADING_OLD, " ").replace(AGENT_OLD, " [agent_instruction]:"),
      (s) => replaceAgentInstructionInjections(replaceHeadingInjections(s))],
  ];
  for (const [name, oldFn, newFn] of rows) {
    it(`${name}: 0 differences over ${CASES.length} cases`, () => {
      expect(CASES.length).toBeGreaterThan(23_000);
      const diffs = CASES.filter((s) => oldFn(s) !== newFn(s)).map((s) => JSON.stringify(s).slice(0, 120));
      expect(diffs.slice(0, 5)).toEqual([]);
      expect(diffs.length).toBe(0);
    });
  }
});
