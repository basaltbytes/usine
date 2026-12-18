// Prints the destinations in a proxy log: host, port, decision, and count.
//   node summarize.mjs <log file>
import { readFileSync } from "node:fs";
const counts = new Map();
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  if (line.length === 0) continue;
  const { kind, host, port, decision } = JSON.parse(line);
  const key = `${decision}\t${host}:${port}\t${kind}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
for (const [key, count] of [...counts].sort()) console.log(`${key}\t${count}`);
