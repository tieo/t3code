import { createZenReadingStore } from "@t3tools/client-runtime/state/zen-overview";
import { t3Platform } from "../../platform/native.ts";

const file = "zen-reading.json";
export const zenReading = createZenReadingStore(
  () => t3Platform().readCacheFile(file),
  (value) => t3Platform().writeCacheFile(file, value),
);
