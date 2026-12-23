import { createFakes, type HangAt } from "./fakes.js";

const [dir, hangAt] = process.argv.slice(2);
await createFakes(dir!, { hangAt: hangAt as HangAt }).crew.cycle();
