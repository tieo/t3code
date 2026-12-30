import { createFileRoute } from "@tanstack/react-router";

import { LinkedViewPage } from "../components/views/LinkedViewPage";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export const Route = createFileRoute("/_chat/views/$viewId")({
  validateSearch: (search: Record<string, unknown>): { readonly environmentId?: EnvironmentId } =>
    typeof search.environmentId === "string" && search.environmentId.trim().length > 0
      ? { environmentId: EnvironmentId.make(search.environmentId.trim()) }
      : {},
  component: LinkedViewPage,
});
