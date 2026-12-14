import { createHash } from "node:crypto";

const decisionPrefix = "Decision: ";
const prompt = "Return the meeting decision without the Decision: prefix. Preserve its wording.";

export const fixtureProvenance = {
  model: "synthetic-meeting-extractor",
  model_version: "1",
  prompt_version: "1",
  prompt_sha256: createHash("sha256").update(prompt, "utf8").digest("hex"),
};

type Source = { id: string; text: string };
type LabeledSource = { source: Source; expectedText: string | null };

export const meetingSource = {
  id: "Fixture.Extraction-Meeting",
  text: "Decision: Send a written agenda before each meeting.",
};

const corpusVersion = "1";
const corpus: LabeledSource[] = [
  { source: meetingSource, expectedText: "Send a written agenda before each meeting." },
  {
    source: { id: "Fixture.Extraction-Recap", text: "Decision: Post a meeting recap every Friday." },
    expectedText: "Post a meeting recap every Friday.",
  },
  {
    source: { id: "Fixture.Extraction-Question", text: "Should we publish a weekly recap?" },
    expectedText: null,
  },
  {
    source: { id: "Fixture.Extraction-Empty", text: "Decision: " },
    expectedText: null,
  },
  {
    source: { id: "Fixture.Extraction-Retraction", text: "Decision: Move the workshop to June. This decision was retracted." },
    expectedText: null,
  },
  {
    source: { id: "Fixture.Extraction-Alternate", text: "Agreed: Keep the workshop on Wednesdays." },
    expectedText: "Keep the workshop on Wednesdays.",
  },
  {
    source: { id: "Fixture.Extraction-Comment", text: "Decision: Send a reminder on Tuesday. (Jordan took the minutes.)" },
    expectedText: "Send a reminder on Tuesday.",
  },
];

export const evaluationSources = corpus.map(({ source }) => source);

export function extractFixture(source: Source) {
  if (!source.text.startsWith(decisionPrefix)) return null;
  const text = source.text.slice(decisionPrefix.length);
  if (text.trim().length === 0) return null;
  return { text, evidenceRef: source.id };
}

function fraction(numerator: number, denominator: number) {
  return denominator === 0 ? null : numerator / denominator;
}

export function scoreExtraction(
  provenance: typeof fixtureProvenance, extract: (source: Source) => ReturnType<typeof extractFixture>,
) {
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;

  for (const { source, expectedText } of corpus) {
    const actual = extract(source);
    if (actual?.evidenceRef === source.id && actual.text === expectedText) {
      truePositives++;
      continue;
    }
    if (actual !== null) falsePositives++;
    if (expectedText !== null) falseNegatives++;
    if (actual === null && expectedText === null) trueNegatives++;
  }

  return {
    event: "evaluation",
    corpus_version: corpusVersion,
    case_count: corpus.length,
    ...provenance,
    true_positives: truePositives,
    false_positives: falsePositives,
    false_negatives: falseNegatives,
    true_negatives: trueNegatives,
    precision: fraction(truePositives, truePositives + falsePositives),
    recall: fraction(truePositives, truePositives + falseNegatives),
  };
}

export function evaluateFixture() {
  return scoreExtraction(fixtureProvenance, extractFixture);
}
