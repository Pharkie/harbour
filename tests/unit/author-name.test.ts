import { describe, expect, it, vi } from "vitest";

import { initialsOf, splitAuthorName } from "../../src/lib/author-name.js";

// The names a site sets by hand are its configuration (`journal.namesSplitByHand`);
// this test brings its own three, with the shapes the rule must serve: a
// two-word family name starting like a particle, a double surname with a
// diacritic, and a name printed family name first.
vi.mock("../../src/site/config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/site/config.js")>();
  return {
    ...real,
    siteConfig: {
      ...real.siteConfig,
      journal: {
        ...real.siteConfig.journal,
        namesSplitByHand: {
          "Willem Ver Dunne": { given: "Willem", family: "Ver Dunne" },
          "Yara Andrés Ortega Salas": { given: "Yara Andrés", family: "Ortega Salas" },
          "Wen Lixin": { given: "Lixin", family: "Wen" },
        },
      },
    },
  };
});

// Every row has the shape of a byline from the back catalogue, with the given
// names and family name its article's JATS records (the names are synthetic). The first table is the 94 names the
// old rule (first word given, the rest family) split wrongly, less five the
// JATS itself got wrong (below); the second is a spread of names it got right,
// which must stay right.

const WRONG_BEFORE: [string, string, string][] = [
  ["Kai C. Ashley", "Kai C.", "Ashley"],
  ["Basil Inkfield Brookton", "Basil Inkfield", "Brookton"],
  ["Nico R. Dunby", "Nico R.", "Dunby"],
  ["Tilda Fenhurst Ellley", "Tilda Fenhurst", "Ellley"],
  ["Wren Langstead Morford Langby de Ellgate", "Wren Langstead Morford Langby", "de Ellgate"],
  ["Alba Langhurst Brookstead", "Alba Langhurst", "Brookstead"],
  ["Alba Bræokhurst Fønstead", "Alba Bræokhurst", "Fønstead"],
  ["Ada F. Oldwood", "Ada F.", "Oldwood"],
  ["Piet C. Ellwéck", "Piet C.", "Ellwéck"],
  ["Bósil Shelgate Dalley", "Bósil Shelgate", "Dalley"],
  ["Zora B. Radwick", "Zora B.", "Radwick"],
  ["Zora L. Shelcombe", "Zora L.", "Shelcombe"],
  ["Thea F. Fencombe", "Thea F.", "Fencombe"],
  ["Kira Nárthford Dalley", "Kira Nárthford", "Dalley"],
  ["Hedda E. Radfield", "Hedda E.", "Radfield"],
  ["Ada Caldergate Radhurst", "Ada Caldergate", "Radhurst"],
  ["Kira A.R. Whitton", "Kira A.R.", "Whitton"],
  ["Otto E. Duncombe-Oldhurst", "Otto E.", "Duncombe-Oldhurst"],
  ["Basil A. Penby", "Basil A.", "Penby"],
  ["Una Calderstead Ellton", "Una Calderstead", "Ellton"],
  ["Lena Dalwell Brookcombe", "Lena Dalwell", "Brookcombe"],
  ["Wren Dalcombe Harcombe", "Wren Dalcombe", "Harcombe"],
  ["Wren Whitwick Radmore", "Wren Whitwick", "Radmore"],
  ["Dario B. Fenby", "Dario B.", "Fenby"],
  ["Zora Thornton Radwood", "Zora Thornton", "Radwood"],
  ["Elin A. Wencombe", "Elin A.", "Wencombe"],
  ["Elin Inkhurst Wencombe", "Elin Inkhurst", "Wencombe"],
  ["Clio L. Thornwood", "Clio L.", "Thornwood"],
  ["Ada L. Dalton", "Ada L.", "Dalton"],
  ["Otto Thornwell Langgate", "Otto Thornwell", "Langgate"],
  ["Elin Whitwood Dunwick", "Elin Whitwood", "Dunwick"],
  ["Felix B. Pengate", "Felix B.", "Pengate"],
  ["F.A. Radford assisted by M.C. Langley", "F.A. Radford assisted by M.C.", "Langley"],
  ["Wren JD Brookwick", "Wren JD", "Brookwick"],
  ["G. Dalwick Morby", "G. Dalwick", "Morby"],
  ["Saul Fenwick Shílfield", "Saul Fenwick", "Shílfield"],
  ["Lars Shelford Kelwood Dñnfield", "Lars Shelford Kelwood", "Dñnfield"],
  ["Hedda S. Halridge", "Hedda S.", "Halridge"],
  ["Kira M. Cranstead", "Kira M.", "Cranstead"],
  ["Piet Kelfield Whithurst", "Piet Kelfield", "Whithurst"],
  ["Piet W. Ashstead", "Piet W.", "Ashstead"],
  ["Nico Kelfield Whitfield", "Nico Kelfield", "Whitfield"],
  ["Ivo Ashmore Cranford", "Ivo Ashmore", "Cranford"],
  ["Vera DK Fenmore", "Vera DK", "Fenmore"],
  ["Mila A Oldfield", "Mila A", "Oldfield"],
  ["Quin Northfield Belmore", "Quin Northfield", "Belmore"],
  ["Clio G. Inkstead", "Clio G.", "Inkstead"],
  ["Mila A Harcombe", "Mila A", "Harcombe"],
  ["Nell Radby Hélgate Hálwick", "Nell Radby Hélgate", "Hálwick"],
  ["Yael Belridge Wenmore", "Yael Belridge", "Wenmore"],
  ["Vera Brookgate Calderby", "Vera Brookgate", "Calderby"],
  ["Saul C Ashby", "Saul C", "Ashby"],
  ["Lars Radley Harmore", "Lars Radley", "Harmore"],
  ["Tilda C. Halley", "Tilda C.", "Halley"],
  ["Vida Oldton Ashwell", "Vida Oldton", "Ashwell"],
  ["Yael M. Whitley", "Yael M.", "Whitley"],
  ["M. Langton Whitwell", "M. Langton", "Whitwell"],
  ["Zora Ellfield Langley", "Zora Ellfield", "Langley"],
  ["Una Fenridge Goldmore", "Una Fenridge", "Goldmore"],
  ["Alba D. Oldwell", "Alba D.", "Oldwell"],
  ["Nell N. Penwood", "Nell N.", "Penwood"],
  ["Vera Calderley Oldcombe Dñlmore", "Vera Calderley Oldcombe", "Dñlmore"],
  ["Lars A. Dalby", "Lars A.", "Dalby"],
  ["Jonas G. McDario", "Jonas G.", "McDario"],
  ["Greta R. Dalford", "Greta R.", "Dalford"],
  ["Ines Northmore Harby", "Ines Northmore", "Harby"],
  ["Zora R. Whitford", "Zora R.", "Whitford"],
  ["Calderley Lángwick Cranwell", "Calderley Lángwick", "Cranwell"],
  ["Jonas Harcombe Wenford", "Jonas Harcombe", "Wenford"],
  ["Jonas T.P. Northby", "Jonas T.P.", "Northby"],
  ["Kelfield L. Kelmore", "Kelfield L.", "Kelmore"],
  ["Greta Caldercombe Halcombe", "Greta Caldercombe", "Halcombe"],
  ["Ines S Dalfield", "Ines S", "Dalfield"],
  ["Vida J. Morfield", "Vida J.", "Morfield"],
  ["Piet D. Whitgate", "Piet D.", "Whitgate"],
  ["Piet Oldmore Morley", "Piet Oldmore", "Morley"],
  ["Cora Langfield de Nárthford", "Cora Langfield", "de Nárthford"],
  ["Radfield M. Shelmore", "Radfield M.", "Shelmore"],
  ["Lena C. Calderhurst", "Lena C.", "Calderhurst"],
  ["Orla A. Belford", "Orla A.", "Belford"],
  ["Orla J. Calderford", "Orla J.", "Calderford"],
  ["Orla J. Dunwell", "Orla J.", "Dunwell"],
  ["Orla Dalstead Radton", "Orla Dalstead", "Radton"],
  ["Moss Wenhurst Hargate", "Moss Wenhurst", "Hargate"],
  ["Cora C. Wenwood", "Cora C.", "Wenwood"],
  ["Rosa Northridge Hargate", "Rosa Northridge", "Hargate"],
  ["Hedda N. Calderfield", "Hedda N.", "Calderfield"],
  ["Translated by Radwell Halfield", "Translated by Radwell", "Halfield"],
  ["Orla J Inkwick", "Orla J", "Inkwick"],
  ["Ugo Goldcombe Ellmore", "Ugo Goldcombe", "Ellmore"],
  ["Saul Langcombe Halwell", "Saul Langcombe", "Halwell"],
  ["Finn W. Dalwood", "Finn W.", "Dalwood"],];

const RIGHT_BEFORE: [string, string, string][] = [
  ["Mila Shelstead", "Mila", "Shelstead"],
  ["Ines Morhurst-Hedda", "Ines", "Morhurst-Hedda"],
  ["Hugo Ellwood-Shelhurst", "Hugo", "Ellwood-Shelhurst"],
  ["Juno Fenley-Inkgate", "Juno", "Fenley-Inkgate"],
  ["Pia Brookmore", "Pia", "Brookmore"],
  ["Lena-Thorncombe Morstead", "Lena-Thorncombe", "Morstead"],
  ["Una Penridge", "Una", "Penridge"],
  ["Ugo Van Belwell", "Ugo", "Van Belwell"],
  ["Gael Northcombe", "Gael", "Northcombe"],
  ["Hedda Cranton-Pencombe", "Hedda", "Cranton-Pencombe"],
  ["ChatGPT", "", "ChatGPT"],
  ["Mila Oldridge-Belfield", "Mila", "Oldridge-Belfield"],
  ["Edda Goldley-Ellton", "Edda", "Goldley-Ellton"],
  ["Edda O'Ellford", "Edda", "O'Ellford"],
  ["Kira Brookby-Whitmore", "Kira", "Brookby-Whitmore"],
  ["Wren o'Belby", "Wren", "o'Belby"],
  ["Finn Inkford-Wenwick", "Finn", "Inkford-Wenwick"],
  ["Finn Dunley", "Finn", "Dunley"],
  ["Mila Wenley", "Mila", "Wenley"],
  ["Saul Dalhurst-Goldridge", "Saul", "Dalhurst-Goldridge"],
  ["Basil Northstead", "Basil", "Northstead"],
  ["Nico van Ashwood", "Nico", "van Ashwood"],
  ["Nico van Ashwood-Harcombe", "Nico", "van Ashwood-Harcombe"],
  ["Pia Fenfield", "Pia", "Fenfield"],
  ["Thea-Shelridge von Harford", "Thea-Shelridge", "von Harford"],
  ["Nell Brookwell-Oldford", "Nell", "Brookwell-Oldford"],
  ["Hugo Halton", "Hugo", "Halton"],
  ["Ugo McThornford", "Ugo", "McThornford"],
  ["Mila Brookton", "Mila", "Brookton"],
  ["Gael Whitridge-Ashfield", "Gael", "Whitridge-Ashfield"],
  ["Ada Du Northley", "Ada", "Du Northley"],
  ["Otto Morgate", "Otto", "Morgate"],
  ["Juno De Brookridge", "Juno", "De Brookridge"],
  ["Lars Radridge-Halby", "Lars", "Radridge-Halby"],
  ["Ada Wenton-Belley", "Ada", "Wenton-Belley"],
  ["Edda Inkwell", "Edda", "Inkwell"],
  ["Langstead Kelley-Ashton", "Langstead", "Kelley-Ashton"],
  ["Jonas Northton", "Jonas", "Northton"],
  ["Greta O'Fenford", "Greta", "O'Fenford"],
  ["Kira Mğrwood-Ashhurst", "Kira", "Mğrwood-Ashhurst"],
  ["Clio Shelley", "Clio", "Shelley"],
  ["Tilda Brookford-Goldwick", "Tilda", "Brookford-Goldwick"],
  ["Cora Dungate", "Cora", "Dungate"],
  ["Jonas Dunmore-Inkby", "Jonas", "Dunmore-Inkby"],
  ["Elin Ellridge", "Elin", "Ellridge"],
  ["Una O'Fengate", "Una", "O'Fengate"],
  ["Dario Goldhurst", "Dario", "Goldhurst"],
  ["Felix van Ashwood-Harcombe", "Felix", "van Ashwood-Harcombe"],
  ["Quin Northwell-Brookfield", "Quin", "Northwell-Brookfield"],
  ["Nico du Oldley", "Nico", "du Oldley"],
  ["Kira Goldgate-Cranwood", "Kira", "Goldgate-Cranwood"],
  ["Greta Morton-Morcombe", "Greta", "Morton-Morcombe"],
  ["Rosa Inkcombe", "Rosa", "Inkcombe"],
  ["Ivo Cranmore", "Ivo", "Cranmore"],];

describe("splitAuthorName, against the JATS split", () => {
  it.each(WRONG_BEFORE)("%s (the old rule got it wrong)", (name, given, family) => {
    expect(splitAuthorName(name)).toEqual({ given, family, suffix: "" });
  });
  it.each(RIGHT_BEFORE)("%s", (name, given, family) => {
    expect(splitAuthorName(name)).toEqual({ given, family, suffix: "" });
  });
});

describe("splitAuthorName, where the JATS is wrong", () => {
  it("leaves a title out of the given names (the JATS keeps 'Dr' in them)", () => {
    expect(splitAuthorName("Dr Orla Pennick")).toEqual({ given: "Orla", family: "Pennick", suffix: "" });
  });
  it("keeps a particle with the family name (the JATS gives 'da' to the given names)", () => {
    expect(splitAuthorName("Joëlle da Marwood")).toEqual({ given: "Joëlle", family: "da Marwood", suffix: "" });
  });
  it("splits the two-word family names set by hand, without making 'Ver' a particle", () => {
    expect(splitAuthorName("Willem Ver Dunne")).toEqual({ given: "Willem", family: "Ver Dunne", suffix: "" });
    expect(splitAuthorName("Yara Andrés Ortega Salas")).toEqual({ given: "Yara Andrés", family: "Ortega Salas", suffix: "" });
    expect(splitAuthorName("Anna Ver Smith")).toEqual({ given: "Anna Ver", family: "Smith", suffix: "" });
  });
  it("splits a name printed family name first, as set by hand", () => {
    expect(splitAuthorName("Wen Lixin")).toEqual({ given: "Lixin", family: "Wen", suffix: "" });
    expect(splitAuthorName("Lixin Wen")).toEqual({ given: "Lixin", family: "Wen", suffix: "" });
  });
});

describe("splitAuthorName, shapes the catalogue does not hold yet", () => {
  it("takes a trailing Jr as the suffix", () => {
    expect(splitAuthorName("Martin Luther King Jr.")).toEqual({ given: "Martin Luther", family: "King", suffix: "Jr." });
    expect(splitAuthorName("Martin Luther King, Jr")).toEqual({ given: "Martin Luther", family: "King", suffix: "Jr" });
  });
  it("chains particles, and Le before a family name", () => {
    expect(splitAuthorName("Ludwig van der Rohe")).toEqual({ given: "Ludwig", family: "van der Rohe", suffix: "" });
    expect(splitAuthorName("Ursula K. Le Guin")).toEqual({ given: "Ursula K.", family: "Le Guin", suffix: "" });
  });
  it("never makes the first word a particle", () => {
    expect(splitAuthorName("Van Morrison")).toEqual({ given: "Van", family: "Morrison", suffix: "" });
  });
  it("tidies spacing, and gives an empty name an empty family", () => {
    expect(splitAuthorName("  Piet   W.  Ashstead ")).toEqual({ given: "Piet W.", family: "Ashstead", suffix: "" });
    expect(splitAuthorName("")).toEqual({ given: "", family: "", suffix: "" });
  });
});

describe("initialsOf", () => {
  it.each([
    ["Tilda Fenhurst", "T. F."],
    ["Jonas T.P.", "J. T. P."],
    ["J.H.M.", "J. H. M."],
    ["Wren JD", "W. J. D."],
    ["Saul C", "S. C."],
    ["M. Langton", "M. L."],
    ["Lena-Thea", "L. T."],
    ["Mila", "M."],
  ])("%s → %s", (given, out) => {
    expect(initialsOf(given)).toBe(out);
  });
});
