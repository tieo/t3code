import { useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator } from "react-native";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { HomeThreadsScreen } from "../home/HomeRouteScreen";
import { incomingShareImports, useIncomingShare } from "./IncomingShareProvider";
import type { IncomingShareDestination } from "./incoming-share-model";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

interface PickerProps {
  readonly flowKey: string;
  readonly routeKey: string;
  readonly shareId: string;
  readonly onNew: () => void;
  readonly onBack: () => void;
}

function ImportThreadShare({
  flowKey,
  routeKey,
  shareId,
  destination,
  threadId,
}: PickerProps & { destination: IncomingShareDestination; threadId: ThreadId }) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const opened = useRef(false);
  const environmentId = EnvironmentId.make(destination.environmentId);
  const phase = useAtomValue(
    incomingShareImports.phaseAtom({
      flowKey,
      routeKey,
      shareId,
      draftKey: scopedThreadKey(environmentId, threadId),
      destination,
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the saved target only after its draft and the inbox consumption are durable.
  useEffect(() => {
    if (!focused || opened.current || phase !== "done") return;
    opened.current = true;
    startOpeningEnvironmentThread(environmentId, threadId);
    navigation.dispatch(StackActions.replace("Thread", { environmentId, threadId }));
  }, [environmentId, threadId, navigation, focused, phase]);
  return <ActivityIndicator className="flex-1" />;
}

export function IncomingSharePicker(props: PickerProps) {
  const { getShare, isLoading } = useIncomingShare();
  const share = getShare(props.shareId);
  const [selected, select] = useState<IncomingShareDestination>();
  const destination = selected ?? share?.destination;
  if (destination?.threadId)
    return (
      <ImportThreadShare
        {...props}
        destination={destination}
        threadId={ThreadId.make(destination.threadId)}
      />
    );
  if (isLoading) return <ActivityIndicator className="flex-1" />;
  return (
    <HomeThreadsScreen
      destinationPicker={{
        onBack: props.onBack,
        onNew: props.onNew,
        onSelectThread: (thread) =>
          select({
            environmentId: thread.environmentId,
            projectId: thread.projectId,
            threadId: thread.id,
          }),
      }}
    />
  );
}
