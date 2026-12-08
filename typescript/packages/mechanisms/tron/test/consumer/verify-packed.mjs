import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const temporary = mkdtempSync(join(tmpdir(), "x402-tron-consumer-"));
try {
  execFileSync("pnpm", ["pack", "--pack-destination", temporary], {
    cwd: packageRoot,
    stdio: "pipe",
  });
  const version = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
  const installRoot = join(temporary, "node_modules/@x402/tron");
  mkdirSync(installRoot, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    join(temporary, `x402-tron-${version}.tgz`),
    "--strip-components=1",
    "-C",
    installRoot,
  ]);
  // Resolve declared runtime dependencies from the verified workspace install;
  // package code and declarations come exclusively from the extracted tarball.
  symlinkSync(join(packageRoot, "node_modules"), join(installRoot, "node_modules"));
  const consumer = `
import { TRON_NILE, type ClientTronSigner } from "@x402/tron";
import { ExactTronScheme as Client } from "@x402/tron/exact/client";
import { ExactTronScheme as Server, MemoryDeliveryStore } from "@x402/tron/exact/server";
import { ExactTronScheme as Facilitator, MemorySettlementStore } from "@x402/tron/exact/facilitator";
const signer: ClientTronSigner = { network: TRON_NILE, address: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf", signTypedData: async () => "0x01" };
new Client(signer);
new Server({ resourceProcessingSeconds: 20, deliveryStore: new MemoryDeliveryStore() });
void Facilitator; void MemorySettlementStore;
`;
  for (const extension of ["mts", "cts"]) {
    const path = join(temporary, `consumer.${extension}`);
    writeFileSync(path, consumer);
    execFileSync(
      join(packageRoot, "node_modules/.bin/tsc"),
      [
        "--noEmit",
        "--module",
        "nodenext",
        "--target",
        "es2022",
        "--strict",
        "--skipLibCheck",
        "--esModuleInterop",
        path,
      ],
      { stdio: "pipe" },
    );
  }
  for (const esm of [false, true]) {
    const modules = [
      "@x402/tron",
      "@x402/tron/exact/client",
      "@x402/tron/exact/server",
      "@x402/tron/exact/facilitator",
    ];
    const code = esm
      ? `for (const name of ${JSON.stringify(modules)}) { const m = await import(name); if (!Object.keys(m).length) throw Error(name); }`
      : `for (const name of ${JSON.stringify(modules)}) { if (!Object.keys(require(name)).length) throw Error(name); }`;
    execFileSync(process.execPath, [...(esm ? ["--input-type=module"] : []), "-e", code], {
      cwd: temporary,
      stdio: "pipe",
    });
  }
  console.log("Packed consumer: all four exports load and typecheck in ESM and CommonJS.");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
