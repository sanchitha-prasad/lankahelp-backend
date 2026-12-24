import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  // Clean seed — no sample providers inserted.
  // Register real providers via /provider/login -> /provider/onboarding.
  const count = await prisma.provider.count();
  console.log(`Database ready (${count} providers).`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
