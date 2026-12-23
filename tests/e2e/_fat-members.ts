/**
 * THE SYNTHETIC THERAPISTS FIND A THERAPIST'S TESTS ARRANGE, ONE PER CASE:
 * the data alone, with no test runner in it, so the browser specs
 * (`_fat-register.ts` arranges them in the server's database) and the server
 * table (tests/integration/find-a-therapist-search-table.integration.test.ts)
 * read the same people.
 *
 * docs/find-a-therapist-spec.md, section 10, names real listings on the beta.
 * The tests run on the seeded register instead (700 fixture members in 26
 * cities), which already shapes most cases; these add the shapes it lacks:
 * a county with two inside (Kent) or one (Essex), a city abroad with nobody
 * else within 150 miles (New York, Vilnius), a capped list (Lisbon, the Isle
 * of Lewis), two people at one postcode, and a bio for every topic row. Every
 * name is invented; none is a member's.
 *
 * 🛑 EVERY POINT IS CLEAR OF EVERY EDGE in `_fat-places.ts`, and the topic
 * words are chosen so the seeded register (whose bios say only "X is an
 * existential psychotherapist working in Y") holds none of them: "sex",
 * "grief", "loss", "couples", "anxiety" and the rest count these people alone.
 */

export type FatMember = {
  /** Fixed where a test compares this person's map pin with another's: the pin
   *  is placed from the record's id, so random ids can land two on one spot. */
  id?: string;
  key: string;
  first: string;
  last: string;
  /** The shown name, when it carries a title. */
  fullName?: string;
  town: string;
  country: string;
  postcode?: string;
  lat: number;
  lng: number;
  accreditation: "UKCP" | "BACP" | "Other";
  languages: string;
  bio: string;
};

export const FAT_MEMBERS = {
  // London, inside Greater London's shape.
  imogenIreland: { key: "imogen-ireland", first: "Imogen", last: "Ireland", town: "Hendon, Middlesex", country: "United Kingdom", postcode: "NW4 4BT", lat: 51.5865, lng: -0.2297, accreditation: "UKCP", languages: "English", bio: "I trained at Middlesex University and work with adults." },
  hesterHayes: { key: "hester-hayes", first: "Hester", last: "Hayes", town: "Islington", country: "United Kingdom", postcode: "N1 2AA", lat: 51.545, lng: -0.095, accreditation: "UKCP", languages: "English", bio: "I work with grief, loss, anxiety and questions of sexuality." },
  annaKnowles: { id: "00000000-0000-4000-8000-00000000fa01", key: "anna-knowles", first: "Anna", last: "Knowles", town: "Highbury", country: "United Kingdom", postcode: "N5 2TX", lat: 51.558946, lng: -0.092603, accreditation: "UKCP", languages: "English, Italian", bio: "Existential therapy for LGBT adults and couples." },
  tamsinHarrow: { id: "00000000-0000-4000-8000-00000000fa02", key: "tamsin-harrow", first: "Tamsin", last: "Harrow", town: "Highbury", country: "United Kingdom", postcode: "N5 2TX", lat: 51.558946, lng: -0.092603, accreditation: "BACP", languages: "English", bio: "Supervision for trainee therapists; UKCP-registered supervisor." },
  marcusMilton: { key: "marcus-milton", first: "Marcus", last: "Milton", town: "Wimbledon", country: "United Kingdom", postcode: "SW19 4AA", lat: 51.4214, lng: -0.2064, accreditation: "UKCP", languages: "English", bio: "Couples therapy, sexual orientation and identity." },
  dafyddLewis: { key: "dafydd-lewis", first: "Dafydd", last: "Lewis", town: "Richmond", country: "United Kingdom", postcode: "TW9 1AA", lat: 51.4613, lng: -0.3037, accreditation: "UKCP", languages: "English", bio: "Anxiety, loss and life transitions." },
  bryonyAchebeLund: { key: "bryony-achebe-lund", first: "Bryony", last: "Achebe-Lund", town: "Kensington", country: "United Kingdom", postcode: "W8 5AA", lat: 51.494, lng: -0.193, accreditation: "UKCP", languages: "English", bio: "Anxiety and depression in working life." },
  // Inside Greater London's bounding box, outside its shape.
  rhianMorrow: { key: "rhian-morrow", first: "Rhian", last: "Morrow", town: "Woking", country: "United Kingdom", postcode: "GU22 7AA", lat: 51.31, lng: -0.48, accreditation: "Other", languages: "English", bio: "Bereavement counselling." },
  // Outside London, its name starts "Saltdean": not a London row.
  petraSaltmarsh: { key: "petra-saltmarsh", first: "Petra", last: "Saltmarsh", town: "Saltdean", country: "United Kingdom", postcode: "BN2 8AA", lat: 50.802, lng: -0.04, accreditation: "UKCP", languages: "English", bio: "Relationships and family life." },
  // Swindon, inside the borough.
  nicoRowe: { key: "nico-rowe", first: "Nico", last: "Rowe", town: "Blunsdon", country: "United Kingdom", postcode: "SN26 7AA", lat: 51.62, lng: -1.8, accreditation: "UKCP", languages: "English", bio: "Anxiety in working life; supervision for counsellors." },
  markWhitlow: { key: "mark-whitlow", first: "Mark", last: "Whitlow", town: "Exeter", country: "United Kingdom", postcode: "EX4 3AA", lat: 50.725, lng: -3.527, accreditation: "UKCP", languages: "English", bio: "Grief and loss after a death; bereavement." },
  // Kent: two inside.
  tamaraSeers: { key: "tamara-seers", first: "Tamara", last: "Seers", town: "Rochester", country: "United Kingdom", postcode: "ME1 1AA", lat: 51.388, lng: 0.505, accreditation: "BACP", languages: "English", bio: "Couple counselling." },
  hugoHetherby: { key: "hugo-hetherby", first: "Hugo", last: "Hetherby", town: "Sandwich", country: "United Kingdom", postcode: "CT13 9AA", lat: 51.274, lng: 1.339, accreditation: "UKCP", languages: "English", bio: "Online therapy across the county." },
  // Essex: one inside. "Essex" in the bio is not "sex".
  antonVenn: { key: "anton-venn", first: "Anton", last: "Venn", town: "Chelmsford", country: "United Kingdom", postcode: "CM1 1AA", lat: 51.736, lng: 0.469, accreditation: "Other", languages: "English", bio: "Online and in person across Essex." },
  emmaJarrow: { key: "emma-jarrow", first: "Emma", last: "Jarrow", town: "Spalding", country: "United Kingdom", postcode: "PE11 1AA", lat: 52.787, lng: -0.153, accreditation: "UKCP", languages: "English", bio: "Disordered eating and body image." },
  // A town whose name starts "London"; "lost" is not "loss".
  lenaThorpe: { key: "lena-thorpe", first: "Lena", last: "Thorpe", town: "Londonthorpe", country: "United Kingdom", postcode: "NG31 9AA", lat: 52.93, lng: -0.6, accreditation: "UKCP", languages: "English", bio: "I lost my way before training." },
  roseScarborough: { key: "rose-scarborough", first: "Rose", last: "Scarborough", town: "Berkhamsted", country: "United Kingdom", postcode: "HP4 1AA", lat: 51.76, lng: -0.565, accreditation: "UKCP", languages: "English", bio: "Couples and families." },
  aineFennickBrookes: { key: "aine-fennick-brookes", first: "Áine", last: "Fennick-Brookes", town: "Milton Keynes", country: "United Kingdom", postcode: "MK9 1AA", lat: 52.0406, lng: -0.7594, accreditation: "UKCP", languages: "English", bio: "Existential psychotherapy." },
  gwenGriffin: { key: "gwen-griffin", first: "Gwen", last: "Griffin", town: "Oxford", country: "United Kingdom", postcode: "OX1 1AA", lat: 51.752, lng: -1.2577, accreditation: "BACP", languages: "English", bio: "Existential psychotherapy." },
  // Thurso: the only listing within 150 miles of the Isle of Lewis.
  jonahWebb: { key: "jonah-webb", first: "Jonah", last: "Webb", town: "Thurso", country: "United Kingdom", postcode: "KW14 7AA", lat: 58.593, lng: -3.522, accreditation: "UKCP", languages: "English", bio: "Sex addiction and compulsive behaviour." },
  // Portugal: the two within 150 miles of Lisbon, nobody inside it.
  elizaPreston: { key: "eliza-preston", first: "Eliza", last: "Preston", town: "Aveiro", country: "Portugal", lat: 40.6405, lng: -8.6538, accreditation: "UKCP", languages: "English, Portuguese", bio: "CBT-informed existential work." },
  ritaValente: { key: "rita-valente", first: "Rita", last: "Valente", town: "Coimbra", country: "Portugal", lat: 40.2033, lng: -8.4103, accreditation: "Other", languages: "English, Portuguese", bio: "Existential psychotherapy." },
  // Paris: Vincennes, outside the city's shape.
  mabelleVincent: { key: "mabelle-vincent", first: "Mabelle", last: "Vincent", town: "Vincennes", country: "France", lat: 48.847, lng: 2.439, accreditation: "UKCP", languages: "English, French", bio: "Existential psychotherapy." },
  // The United States: New York, and Chicago more than 150 miles from it.
  linusGarth: { key: "linus-garth", first: "Linus", last: "Garth", fullName: "Prof. Linus Garth", town: "New York", country: "United States", lat: 40.7306, lng: -73.9866, accreditation: "UKCP", languages: "English", bio: "Existential analysis." },
  coraLindqvist: { key: "cora-lindqvist", first: "Cora", last: "Lindqvist", town: "Chicago", country: "United States", lat: 41.8781, lng: -87.6298, accreditation: "Other", languages: "English", bio: "Online sessions." },
  // Vilnius: four inside, nobody else within 150 miles, all within 150 of Belarus's middle.
  rasaPetraityte: { key: "rasa-petraityte", first: "Rasa", last: "Petraityte - Kairiene", town: "Vilnius", country: "Lithuania", lat: 54.6872, lng: 25.2797, accreditation: "UKCP", languages: "English, Lithuanian", bio: "Existential psychotherapy." },
  onaValaitiene: { key: "ona-valaitiene", first: "Ona", last: "Valaitiene", town: "Vilnius", country: "Lithuania", lat: 54.7, lng: 25.25, accreditation: "UKCP", languages: "English, Lithuanian", bio: "Existential psychotherapy." },
  tomasGrigas: { key: "tomas-grigas", first: "Tomas", last: "Grigas", town: "Vilnius", country: "Lithuania", lat: 54.68, lng: 25.3, accreditation: "UKCP", languages: "English, Lithuanian", bio: "Existential psychotherapy." },
  ievaBartas: { key: "ieva-bartas", first: "Ieva", last: "Bartas", town: "Vilnius", country: "Lithuania", lat: 54.69, lng: 25.27, accreditation: "UKCP", languages: "English, Lithuanian", bio: "Existential psychotherapy." },
} satisfies Record<string, FatMember>;

export type FatKey = keyof typeof FAT_MEMBERS;

/** The name a row shows. */
export const shownName = (m: FatMember): string => m.fullName ?? `${m.first} ${m.last}`;
