// Settings: the DMARC template written for a new order domain can be read and saved over HTTP,
// and a value that is not a DMARC record is refused. Scratch database only.
import type { AddressInfo } from "node:net";
import { check, section, summary } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { getDmarcTemplate } from "../../src/modules/settings/settings.service";

async function main() {
  const { createApp } = await import("../../src/app");
  const { signToken } = await import("../../src/modules/auth/auth.service");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`;
  const admin = signToken({ sub: "staff-admin", email: "admin@deliverly.test", role: "admin" });
  const support = signToken({ sub: "staff-support", email: "support@deliverly.test", role: "support" });
  const call = async (method: string, token: string, body?: unknown) => {
    const res = await fetch(base, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => null)) as Record<string, string> | null };
  };

  try {
    section("DMARC template over HTTP");
    await prisma.setting.deleteMany({ where: { key: "dmarc_template" } });
    const first = await call("GET", support);
    check("default shown", first.data?.dmarc_template === "v=DMARC1; p=none; rua=mailto:{admin}", first.data?.dmarc_template);

    const good = "v=DMARC1; p=quarantine; rua=mailto:{admin}";
    const saved = await call("PATCH", admin, { dmarc_template: `  ${good}  ` });
    check("admin saves a DMARC record (trimmed)", saved.status === 200 && (await getDmarcTemplate()) === good, saved);

    const bad = await call("PATCH", admin, { dmarc_template: "p=reject" });
    check("not a DMARC record: 400", bad.status === 400, bad);
    check("  the saved value is kept", (await getDmarcTemplate()) === good);

    const bySupport = await call("PATCH", support, { dmarc_template: good });
    check("support can't change settings", bySupport.status === 403, bySupport.status);

    const other = await call("PATCH", admin, { migration_concurrency: 3 });
    check("saving other settings leaves the template", other.status === 200 && (await getDmarcTemplate()) === good);
  } finally {
    await prisma.setting.deleteMany({ where: { key: "dmarc_template" } });
    server.close();
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
