// Resource server offering escrowed settlement. See README.md.
// WINDOW_SECONDS is shortened for the demo; the spec floor is 120.
import { createApp, RESOURCE } from "./escrow.mjs";

const port = Number(process.env.PORT ?? 4021);
const windowSeconds = Number(process.env.WINDOW_SECONDS ?? 10);
const { server } = createApp({ windowSeconds });
server.listen(port, () =>
  console.log(`escrowed-settlement server on http://localhost:${port}${RESOURCE} (window ${windowSeconds}s)`),
);
