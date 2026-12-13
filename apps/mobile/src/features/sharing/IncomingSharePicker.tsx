import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  filterSearchableThreads,
  threadTitleMatchesQuery,
} from "@t3tools/client-runtime/state/thread-search";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { incomingShareImports, useIncomingShare } from "./IncomingShareProvider";
import type { IncomingShareDestination } from "./incoming-share-model";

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
  return <ChooseThread {...props} select={select} />;
}

function ChooseThread({
  onBack,
  onNew,
  select,
}: PickerProps & { select: (target: IncomingShareDestination) => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search threads`,
    accessibilityLabel: gt`Search threads`,
    clearAccessibilityLabel: gt`Clear thread search`,
    mode: "inline" as const,
    compactToolbar: true,
  };
  const inset = useSearchToolbarInset(search);
  const labels = useSavedEnvironmentLabels();
  const projects = new Map(
    useProjects().map((p) => [scopedProjectKey(p.environmentId, p.id), p.title]),
  );
  const ids = useWorkspaceEnvironments()
    .filter((e) => e.isEnabled)
    .map((e) => e.environmentId);
  useThreadSearch(ids, query, { titlesOnly: true });
  const rows = filterSearchableThreads(useVisibleThreadShells())
    .filter((t) => ids.includes(t.environmentId) && threadTitleMatchesQuery(t.title, query.trim()))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Destination`}
        onBack={onBack}
        search={search}
        actions={[{ accessibilityLabel: gt`New thread`, icon: "plus", onPress: onNew }]}
      />
      <LegendList
        data={rows}
        renderScrollComponent={NativeScrollView}
        recycleItems
        estimatedItemSize={64}
        className="flex-1"
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, inset) + 16,
        }}
        keyExtractor={(t) => scopedThreadKey(t.environmentId, t.id)}
        ListEmptyComponent={
          <Text className="p-5 text-center text-foreground-muted">
            <T>No matching threads</T>
          </Text>
        }
        renderItem={({ item, index }) => (
          <SelectionRow
            title={item.title.trim() || gt`Untitled thread`}
            subtitle={[
              projects.get(scopedProjectKey(item.environmentId, item.projectId)),
              labels.get(item.environmentId),
            ]
              .filter(Boolean)
              .join(" · ")}
            selected={false}
            isFirst={index === 0}
            isLast={index === rows.length - 1}
            onPress={() =>
              select({
                environmentId: item.environmentId,
                projectId: item.projectId,
                threadId: item.id,
              })
            }
          />
        )}
      />
    </View>
  );
}
