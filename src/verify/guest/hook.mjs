// Records the entrypoint script executed by each traced Node.js process, since V8 coverage JSON omits argv[1].
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

if (isMainThread && process.env.NODE_V8_COVERAGE) {
  let main = process.argv[1] ?? "";
  try {
    main = realpathSync(main);
  } catch {} // Inline invocations like `node -e` have no real file path.
  const dir = `${process.env.NODE_V8_COVERAGE}-main`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${process.pid}`, main);
}
