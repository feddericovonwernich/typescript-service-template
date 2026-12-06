import { mkdir, writeFile } from "node:fs/promises";
import { createApp } from "../dist/app.js";

const app = createApp(() =>
  Promise.reject(
    new Error("Readiness is unavailable during schema generation"),
  ),
);
try {
  await app.ready();
  await mkdir("target/quality", { recursive: true });
  await writeFile(
    "target/quality/openapi.json",
    `${JSON.stringify(app.swagger(), null, 2)}\n`,
  );
} finally {
  await app.close();
}
