import { readFileSync } from "node:fs";
import { closeMongoClientForTests, diagnoseMongoConnectivity } from "@/lib/chat/mongo";

for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
  const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
  if (!match || process.env[match[1]] != null) continue;
  process.env[match[1]] = match[2];
}

async function main(): Promise<void> {
  const diagnosis = await diagnoseMongoConnectivity();
  console.log(JSON.stringify(diagnosis, null, 2));
  await closeMongoClientForTests();
}

void main();
