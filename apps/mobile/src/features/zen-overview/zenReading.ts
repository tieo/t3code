import { createZenReadingStore } from "@t3tools/client-runtime/state/zen-overview";
import { writeFileAtomically } from "../../lib/atomic-file";

async function readingFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "zen-reading.json");
}
export const zenReading = createZenReadingStore(
  async () => {
    const file = await readingFile();
    return file.exists ? file.text() : null;
  },
  async (value) => writeFileAtomically(await readingFile(), value),
);
