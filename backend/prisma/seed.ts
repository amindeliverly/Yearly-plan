import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  console.log("Seeding initial data...");

  const seedStaff = [
    { email: "suvokumar73@gmail.com", fullName: "System Owner" },
    { email: "setup.reachoutly@gmail.com", fullName: "Setup Reachoutly" },
  ];

  for (const s of seedStaff) {
    await prisma.staffUser.upsert({
      where: { email: s.email },
      update: { isActive: true, role: "super_admin" },
      create: {
        email: s.email,
        fullName: s.fullName,
        role: "super_admin",
        isActive: true,
      },
    });
  }

  await prisma.notificationRule.create({
    data: {
      ruleType: "low_license_threshold",
      thresholdValue: 3,
      channels: { email: true, slack: false },
      recipients: ["suvokumar73@gmail.com"],
      isActive: true,
    },
  });

  await prisma.notificationRule.create({
    data: {
      ruleType: "renewal_reminder",
      daysBefore: 30,
      channels: { email: true },
      recipients: ["suvokumar73@gmail.com"],
      isActive: true,
    },
  });

  await prisma.notificationRule.create({
    data: {
      ruleType: "job_failure",
      channels: { email: true },
      recipients: ["suvokumar73@gmail.com"],
      isActive: true,
    },
  });

  console.log("Seed complete.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
