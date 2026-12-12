import fs from "node:fs";
import path from "node:path";
import {
  embedTextsForScript,
  loadPolicyDocsForProfile,
} from "./embed-documents.ts";
import { cosineSimilarity } from "../src/embeddings.ts";
import {
  DEFAULT_POLICY_SIMILARITY_THRESHOLD,
  TEST_POLICY_SIMILARITY_THRESHOLD,
} from "../src/retrieval.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");

type CompanyProfile = "companyA" | "companyB";
type EvalMode = "real" | "test";

interface EvalQuestion {
  id: string;
  company: CompanyProfile;
  query: string;
  expected: "abstain" | { document: string; line: number };
}

interface EvalSuite {
  version: string;
  gate: {
    minFoundInTop3: number;
    minAbstentionAccuracy: number;
  };
  questions: EvalQuestion[];
}

interface EmbeddedPassage {
  company: CompanyProfile;
  document: string;
  title: string;
  line: number;
  content: string;
  embedding: number[];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const modeFlag = args.find((a) => a.startsWith("--mode="));
  const thresholdFlag = args.find((a) => a.startsWith("--threshold="));

  const envMode = process.env.EMBEDDER_MODE?.trim().toLowerCase();
  const rawMode =
    modeFlag?.slice("--mode=".length) ??
    (envMode === "workers_ai" || envMode === "real" ? "real" : "test");
  const mode: EvalMode = rawMode === "real" ? "real" : "test";

  const defaultThreshold =
    mode === "real"
      ? DEFAULT_POLICY_SIMILARITY_THRESHOLD
      : TEST_POLICY_SIMILARITY_THRESHOLD;
  const threshold = thresholdFlag
    ? Number(thresholdFlag.slice("--threshold=".length))
    : defaultThreshold;

  const evalPath = path.join(STEP_DIR, "evals", "retrieval.json");
  const suite = JSON.parse(fs.readFileSync(evalPath, "utf8")) as EvalSuite;

  const passages: EmbeddedPassage[] = [];
  const passageTexts: string[] = [];

  for (const company of ["companyA", "companyB"] as const) {
    const docs = loadPolicyDocsForProfile(company, STEP_DIR);
    for (const doc of docs) {
      for (const p of doc.passages) {
        passageTexts.push(p.content);
        passages.push({
          company,
          document: doc.documentId,
          title: doc.title,
          line: p.line,
          content: p.content,
          embedding: [],
        });
      }
    }
  }

  const queryTexts = suite.questions.map((q) => q.query);
  const allVectors = await embedTextsForScript(
    [...passageTexts, ...queryTexts],
    mode,
    STEP_DIR,
  );

  for (let i = 0; i < passages.length; i += 1) {
    passages[i]!.embedding = allVectors[i]!;
  }
  const queryVectors = allVectors.slice(passages.length);

  let answerableTotal = 0;
  let foundInTop3Count = 0;
  let abstentionTotal = 0;
  let abstentionCorrectCount = 0;

  let minAnswerableTopSim = 1;
  let maxOffTopicTopSim = 0;

  console.log(
    `Retrieval Eval | mode=${mode} | threshold=${threshold.toFixed(2)} | questions=${suite.questions.length}`,
  );

  for (let i = 0; i < suite.questions.length; i += 1) {
    const q = suite.questions[i]!;
    const qVec = queryVectors[i]!;
    const companyPassages = passages.filter((p) => p.company === q.company);

    const ranked = companyPassages
      .map((p) => ({
        document: p.document,
        line: p.line,
        similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const topSim = ranked[0]?.similarity ?? 0;
    const qualifying = ranked.filter((r) => r.similarity >= threshold);
    const abstained = qualifying.length === 0;

    if (q.expected === "abstain") {
      abstentionTotal += 1;
      maxOffTopicTopSim = Math.max(maxOffTopicTopSim, topSim);
      const passed = abstained;
      if (passed) {
        abstentionCorrectCount += 1;
      }
      console.log(
        `[${passed ? "PASS" : "FAIL"}] ${q.id} (${q.company}) expected=abstain topSim=${topSim.toFixed(4)} abstained=${abstained} top1=${ranked[0]?.document}:${ranked[0]?.line}`,
      );
    } else {
      answerableTotal += 1;
      minAnswerableTopSim = Math.min(minAnswerableTopSim, topSim);
      const expectedTarget = q.expected;
      const expectedRef = `${expectedTarget.document}:${expectedTarget.line}`;
      const hit = qualifying.some(
        (r) =>
          r.document === expectedTarget.document &&
          r.line === expectedTarget.line,
      );
      if (hit) {
        foundInTop3Count += 1;
      }
      const top3Refs = qualifying
        .map((r) => `${r.document}:${r.line}(${r.similarity.toFixed(3)})`)
        .join(", ");
      console.log(
        `[${hit ? "PASS" : "FAIL"}] ${q.id} (${q.company}) expected=${expectedRef} topSim=${topSim.toFixed(4)} returned=[${top3Refs}]`,
      );
    }
  }

  const foundInTop3 =
    answerableTotal === 0 ? 1 : foundInTop3Count / answerableTotal;
  const abstentionAccuracy =
    abstentionTotal === 0 ? 1 : abstentionCorrectCount / abstentionTotal;

  console.log("---");
  console.log(
    `found_in_top_3: ${foundInTop3Count}/${answerableTotal} (${(foundInTop3 * 100).toFixed(1)}%) [gate >= ${(suite.gate.minFoundInTop3 * 100).toFixed(1)}%]`,
  );
  console.log(
    `abstention_accuracy: ${abstentionCorrectCount}/${abstentionTotal} (${(abstentionAccuracy * 100).toFixed(1)}%) [gate >= ${(suite.gate.minAbstentionAccuracy * 100).toFixed(1)}%]`,
  );
  console.log(
    `similarity_band: min_answerable_top=${minAnswerableTopSim.toFixed(4)}, max_off_topic_top=${maxOffTopicTopSim.toFixed(4)}, threshold=${threshold.toFixed(2)}`,
  );

  if (
    foundInTop3 < suite.gate.minFoundInTop3 ||
    abstentionAccuracy < suite.gate.minAbstentionAccuracy
  ) {
    console.error("Retrieval evaluation failed quality gate.");
    process.exit(1);
  }
}

await main();
