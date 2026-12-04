import { expect, it } from "vitest";

import { initialsFromName } from "../../src/lib/avatar";

it("initialsFromName takes letters, never a bracket or a digit", () => {
  expect(initialsFromName("CEC College (UKCP)")).toBe("CC");
  expect(initialsFromName("Mary (Molly) Smith")).toBe("MS");
  expect(initialsFromName("Simone de Beauvoir")).toBe("SB");
  expect(initialsFromName("Émile Zola")).toBe("ÉZ");
  expect(initialsFromName("Prospero")).toBe("P");
  expect(initialsFromName("(UKCP)")).toBe("");
  expect(initialsFromName("Dr Ada Nkemelu")).toBe("AN");
});
