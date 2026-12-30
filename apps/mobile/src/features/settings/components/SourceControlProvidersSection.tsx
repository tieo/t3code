import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type M, msg } from "gt-react-native";

export const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0], m: M) => {
  const error = squashAtomCommandFailure(result);
  return thrownErrorMessage(error) ?? m(msg("The settings could not be saved."));
};
