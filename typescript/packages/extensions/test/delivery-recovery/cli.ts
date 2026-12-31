import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateRecordedRun,
  loadVectorPack,
  runReferenceSimulation,
  type RecordedRunObservations,
} from "./evaluator";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_VECTORS_PATH = resolve(HERE, "vectors.json");

interface ParsedCliArgs {
  vectorsPath: string;
  replayPath?: string;
  dumpPath?: string;
}

/**
 * Parses CLI flags strictly, rejecting unknown flags or flags missing their required values.
 *
 * @param argv - Command-line arguments excluding `node` and script path.
 * @returns Validated CLI flag selections.
 */
function parseCliArgs(argv: string[]): ParsedCliArgs {
  let vectorsPath = DEFAULT_VECTORS_PATH;
  let replayPath: string | undefined;
  let dumpPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag !== "--vectors" && flag !== "--replay" && flag !== "--dump-reference") {
      throw new Error(`Unknown CLI argument: ${flag}`);
    }
    const next = argv[i + 1];
    if (next === undefined || next.trim().length === 0 || next.startsWith("--")) {
      throw new Error(`Missing required path value for ${flag}`);
    }
    if (flag === "--vectors") {
      vectorsPath = next;
    } else if (flag === "--replay") {
      replayPath = next;
    } else {
      dumpPath = next;
    }
    i += 1;
  }

  return { vectorsPath, replayPath, dumpPath };
}

/**
 * Runs the offline delivery-recovery conformance CLI for reference simulation or external replay.
 *
 * @param argv - Command-line arguments excluding `node` and script path.
 * @returns Process exit code (`0` when all six cases pass, `1` on invalid CLI args, mismatch, or undecided).
 */
export function runCli(argv: string[]): number {
  try {
    const { vectorsPath, replayPath, dumpPath } = parseCliArgs(argv);
    const pack = loadVectorPack(vectorsPath);

    const observations: RecordedRunObservations = replayPath
      ? (JSON.parse(readFileSync(replayPath, "utf8")) as RecordedRunObservations)
      : runReferenceSimulation(pack, {
          v602: "strict-conflict",
          v605: "conflict-409-dual-timing",
          v606: "opaque-404",
          bindOptionalProfileFields: true,
        });

    if (dumpPath) {
      writeFileSync(dumpPath, `${JSON.stringify(observations, null, 2)}\n`, "utf8");
    }

    const report = evaluateRecordedRun(pack, observations);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.overallPassed ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  process.exitCode = runCli(process.argv.slice(2));
}
