// Reads the lock file in argv[2] again and again until it is killed. Each read holds its shared lock
// for 200 ms, and the next one starts at once, so a start that doesn't wait overlaps with a read.
import { DatabaseSync } from "node:sqlite";

const READ_MS = 200;
const SQLITE_BUSY = 5;

const database = new DatabaseSync(process.argv[2], { readOnly: true, timeout: 0 });
const pause = new Int32Array(new SharedArrayBuffer(4));
let reads = 0;
for (;;) {
  database.exec("BEGIN");
  try {
    database.prepare("SELECT count(*) FROM sqlite_master").get();
    reads += 1;
    if (reads === 1) process.stdout.write("reading\n");
  } catch (error) {
    if (error.errcode !== SQLITE_BUSY) throw error;
  }
  Atomics.wait(pause, 0, 0, READ_MS);
  database.exec("COMMIT");
}
