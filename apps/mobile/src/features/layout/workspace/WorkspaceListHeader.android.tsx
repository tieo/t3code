import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard, View, type TextInputInstance } from "react-native";

import { AndroidHeaderIconButton } from "../../../components/ui/AndroidScreenHeader.android";
import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import { openZenOverview } from "../../zen-overview/zen-overview-navigation";
import { useZenStartCount } from "../../zen-overview/useZenOverview";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls();
  const threadsSelected = useWorkspaceTabsSelector((state) => state.selectedTab === "threads");
  const isTabActive = workspace?.isTabActive;
  const homeFocused = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const listFocused = homeFocused && (workspace === null || threadsSelected === true);
  const connectionState = useWorkspaceConnectionState();
  const zenCount = useZenStartCount();
  const { search, sidebar } = props;
  const onSearchQueryChange = search.onChangeText;
  const searchInputRef = useRef<TextInputInstance>(null);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      onSearchQueryChange(query);
      searchInputRef.current?.focus();
    },
    () => onSearchQueryChange(""),
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const searching = searchOpen || search.value.length > 0;
  const openSearch = () => {
    sidebar?.onRequestVisibility();
    setSearchOpen(true);
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);

  const closeSearch = () => {
    searchHistory.remember(search.value);
    onSearchQueryChange("");
    setSearchOpen(false);
    Keyboard.dismiss();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler while searching to close search on Android back
  useEffect(() => {
    if (!searching || !listFocused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens can keep effects alive after a detail route opens.
      const state = navigation.getState();
      if (
        !state ||
        state.routes[state.index]?.name !== "Home" ||
        isTabActive?.("threads") === false
      )
        return false;
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else closeSearch();
      return true;
    });
    return () => subscription.remove();
  }, [closeSearch, searching, listFocused, navigation, isTabActive]);

  return (
    <AppBar
      title="T3 Code"
      titleContent={
        <WorkspaceBrandTitle
          accessibilityLabel={props.accessibilityLabel}
          onOpenEnvironments={props.onOpenEnvironments}
        />
      }
      search={{
        inputRef: searchInputRef,
        value: search.value,
        onChangeText: onSearchQueryChange,
        placeholder: search.placeholder,
        accessibilityLabel: search.accessibilityLabel,
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
        onSubmit: () => searchHistory.remember(search.value),
        onClear: () => searchHistory.remember(search.value),
      }}
      trailing={
        connectionState.hasConnections ? (
          <View>
            <AndroidHeaderIconButton
              accessibilityLabel={gt`Zen overview, ${{ count: zenCount }} waiting`}
              icon="water.waves"
              iconScale={20 / 24}
              onPress={openZenOverview}
            />
            {zenCount === 0 ? null : (
              <View
                pointerEvents="none"
                className="absolute right-1 top-1 h-4 min-w-4 items-center justify-center rounded-full bg-warning-foreground px-1"
              >
                <Text textRole="micro" className="font-t3-bold tabular-nums text-screen">
                  {zenCount}
                </Text>
              </View>
            )}
          </View>
        ) : undefined
      }
      menus={
        connectionState.hasConnections
          ? [
              {
                title: gt`Filter threads`,
                icon: workspaceListFilterIcon(props.filter.customized),
                items: [
                  ...props.filter.items,
                  ...(searchHistory.menu
                    ? [
                        {
                          id: "search-history",
                          title: searchHistory.menu.title,
                          items: searchHistory.menu.items,
                        },
                      ]
                    : []),
                ],
              },
            ]
          : undefined
      }
    />
  );
}
