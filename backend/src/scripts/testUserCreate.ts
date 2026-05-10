import { JWT } from "google-auth-library";
import { getServiceAccountKey } from "../lib/credentialVault.js";
import { googleApiScopes } from "../lib/config.js";

async function main() {
  const email = process.argv[2]!;
  const key = await getServiceAccountKey();
  const jwt = new JWT({ email: key.client_email, key: key.private_key, scopes: googleApiScopes, subject: email });
  await jwt.authorize();
  const access = jwt.credentials.access_token as string;

  console.log(`Impersonator: ${email}\n`);

  // Test 1: User info (read self)
  console.log("=== users.get (self) ===");
  let r = await fetch(`https://admin.googleapis.com/admin/directory/v1/users/${encodeURIComponent(email)}?projection=full`, {
    headers: { Authorization: `Bearer ${access}` },
  });
  console.log(`Status: ${r.status}`);
  if (r.ok) {
    const d = await r.json() as { primaryEmail: string; isAdmin: boolean; isDelegatedAdmin: boolean; roles?: unknown };
    console.log(`  isAdmin: ${d.isAdmin}, isDelegatedAdmin: ${d.isDelegatedAdmin}`);
  }

  // Test 2: Try creating a test user
  console.log("\n=== users.insert (test user) ===");
  const testEmail = `test-perm-check-${Date.now()}@${email.split("@")[1]}`;
  r = await fetch("https://admin.googleapis.com/admin/directory/v1/users", {
    method: "POST",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      primaryEmail: testEmail,
      name: { givenName: "Test", familyName: "Perm" },
      password: "TestP@ssw0rd123!",
      changePasswordAtNextLogin: false,
    }),
  });
  console.log(`Status: ${r.status}`);
  const txt = await r.text();
  console.log(txt.slice(0, 400));

  if (r.ok) {
    // cleanup
    await fetch(`https://admin.googleapis.com/admin/directory/v1/users/${encodeURIComponent(testEmail)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${access}` },
    });
    console.log("(cleaned up test user)");
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
