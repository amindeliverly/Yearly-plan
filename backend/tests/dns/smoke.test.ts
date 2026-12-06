import { check, summary } from "../lib/check";
import { seal, open, secretBoxReady } from "../../src/lib/secretBox";
import { prisma } from "../../src/lib/database";

async function main() {
  check("secretBox ready with the test key", secretBoxReady());
  check("seal/open round trip", open(seal("hello")) === "hello");
  check("database reachable", (await prisma.dnsAccount.count()) === 0);
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
