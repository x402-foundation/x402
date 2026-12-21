import { run } from "./http";
import { aux } from "./quai";

const main = async () => {
  for (const vector of aux) console.log(await run(vector));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
