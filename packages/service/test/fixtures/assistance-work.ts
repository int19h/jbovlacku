import type { AssistanceService } from "../../src/assistance.ts";
import { waitFor } from "./wait-for.ts";

/** Wait for detached test jobs and their final durable budget write. */
export async function waitForAssistance(
  service: AssistanceService,
): Promise<void> {
  const state = service as unknown as {
    running: number;
    budgetTail: Promise<void>;
  };
  await waitFor(async () => {
    await service.drainEmbeddingTransports();
    if (state.running !== 0) return false;
    await state.budgetTail;
    return true;
  }, "The mocked assistance jobs did not finish.");
}
