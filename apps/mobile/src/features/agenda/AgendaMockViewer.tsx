import {
  ZOOM_MAX,
  ZOOM_MIN,
  agendaEdgeOvershoot,
  agendaEdgeSwitch,
  agendaZoomClamp,
  agendaZoomStep,
  agendaZoomToggleFit,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaActionState } from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaOptionV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { htmlRenderFrameHeight } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { htmlRenderRowHeight, ThreadHtmlRender } from "../threads/HtmlRenderWebView";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaMockFrame } from "./agendaModel";
import { TextButton } from "./AgendaOrb";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

type ReadyMock = Extract<AgendaOptionV3["mock"], { state: "ready" }>;
const STAGE_START_ZOOM = 0.64;
const readyRender = (mock: ReadyMock) => ({
  attachmentId: mock.attachmentId,
  title: mock.title,
  height: mock.height ?? 0,
});

/** A mock that has not drawn yet keeps a frame at its final size with a pending mark. */
function MockPlaceholder(props: {
  readonly width: number;
  readonly height: number;
  readonly mock: AgendaOptionV3["mock"];
  readonly retry: AgendaActionState;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const frame = agendaMockFrame(props.mock);
  return (
    <View
      className="items-center justify-center gap-2 rounded-xl border"
      style={{ width: props.width, height: props.height, borderColor: colors.line }}
    >
      {frame.kind === "pending" ? (
        <AppActivityIndicator />
      ) : frame.kind === "missing" ? (
        <>
          <SymbolView name="exclamationmark.triangle" size={22} tintColor={colors.gold} />
          <Text className="px-4 text-center" style={{ color: colors.ink }}>
            {frame.reason}
          </Text>
          {props.retry.phase === "failed" ? (
            <Text className="px-4 text-center" style={{ color: colors.red, fontSize: 13 }}>
              {props.retry.reason}
            </Text>
          ) : null}
          <TextButton
            label={gt`Retry`}
            disabled={props.retry.phase === "pending"}
            onPress={props.onRetry}
          />
        </>
      ) : (
        <Text style={{ color: colors.muted }}>{gt`This option has no mock`}</Text>
      )}
    </View>
  );
}

function ZoomableFrame(props: {
  readonly mock: ReadyMock;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly zoom: number;
  readonly width: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly onZoom: (zoom: number) => void;
  readonly onSwitch: (direction: -1 | 1) => void;
}) {
  const colors = useZenColors();
  const { mock, width, zoom } = props;
  const naturalHeight = htmlRenderRowHeight(htmlRenderFrameHeight(readyRender(mock), width));
  const pinch = useSharedValue(1);
  const base = useSharedValue(zoom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pinch worklet reads the committed zoom from a shared value
  useEffect(() => {
    base.set(zoom);
  }, [base, zoom]);
  const commitZoom = useEffectEvent((value: number) => props.onZoom(agendaZoomClamp(value)));
  const offset = useRef({ start: 0, now: 0 });
  const markStart = useEffectEvent(() => {
    offset.current.start = offset.current.now;
  });
  // A drag counts toward switching only past the page edge: what the scroll consumed is panning.
  const commitPan = useEffectEvent((translationX: number) => {
    const direction = agendaEdgeSwitch(
      agendaEdgeOvershoot({
        translationX,
        startOffset: offset.current.start,
        endOffset: offset.current.now,
        maxOffset: Math.max(0, width * zoom - props.viewport.width),
      }),
    );
    if (direction !== 0) props.onSwitch(direction);
  });
  const [gesture] = useState(() =>
    Gesture.Simultaneous(
      Gesture.Pinch()
        .onUpdate((event) => {
          pinch.set(event.scale);
        })
        .onEnd((event) => {
          pinch.set(1);
          runOnJS(commitZoom)(base.get() * event.scale);
        }),
      Gesture.Pan()
        .activeOffsetX([-24, 24])
        .failOffsetY([-16, 16])
        .onBegin(() => {
          runOnJS(markStart)();
        })
        .onEnd((event) => {
          runOnJS(commitPan)(event.translationX);
        }),
    ),
  );
  const live = useAnimatedStyle(() => ({ transform: [{ scale: pinch.get() }] }));
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[{ flex: 1, backgroundColor: colors.bg }, live]}>
        <ScrollView
          horizontal
          style={{ flex: 1 }}
          showsHorizontalScrollIndicator={false}
          scrollEventThrottle={16}
          onScroll={(event) => {
            offset.current.now = event.nativeEvent.contentOffset.x;
          }}
        >
          <ScrollView
            nestedScrollEnabled
            style={{ width: Math.max(width * zoom, props.viewport.width) }}
          >
            <View style={{ width: width * zoom, height: naturalHeight * zoom }}>
              <View
                style={{
                  width,
                  height: naturalHeight,
                  transform: [{ scale: zoom }],
                  transformOrigin: "top left",
                }}
              >
                <ThreadHtmlRender
                  key={mock.attachmentId}
                  render={readyRender(mock)}
                  frameWidth={width}
                  environmentId={props.environmentId}
                  citeItemId={undefined}
                  threadId={props.threadId}
                  iconColor={colors.zen}
                />
              </View>
            </View>
          </ScrollView>
        </ScrollView>
      </Animated.View>
    </GestureDetector>
  );
}

/** Zoom, percent and full screen controls for the shown mock. */
export function MockZoomBar(props: {
  readonly zoom: number;
  readonly onStep: (direction: 1 | -1) => void;
  readonly onToggleFit: () => void;
  readonly onFullScreen?: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  return (
    <View className="flex-row items-center">
      <IconControl
        icon="minus"
        label={gt`Zoom out`}
        disabled={props.zoom <= ZOOM_MIN}
        onPress={() => props.onStep(-1)}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Fit the whole page`}
        className="h-12 min-w-[52px] items-center justify-center"
        onPress={props.onToggleFit}
        accessibilityHint={gt`Fit the whole page`}
      >
        <Text
          style={{ color: colors.ink, fontSize: 13 }}
        >{`${Math.round(props.zoom * 100)} %`}</Text>
      </Pressable>
      <IconControl
        icon="plus"
        label={gt`Zoom in`}
        disabled={props.zoom >= ZOOM_MAX}
        onPress={() => props.onStep(1)}
      />
      {props.onFullScreen ? (
        <IconControl
          icon="arrow.up.left.and.arrow.down.right"
          label={gt`Full screen`}
          onPress={props.onFullScreen}
        />
      ) : null}
    </View>
  );
}

function IconControl(props: {
  readonly icon: Parameters<typeof SymbolView>[0]["name"];
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  const colors = useZenColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      className="h-12 w-12 items-center justify-center"
      onPress={props.onPress}
      accessibilityHint={props.label}
    >
      <SymbolView
        name={props.icon}
        size={18}
        tintColor={props.disabled ? colors.line : colors.ink}
      />
    </Pressable>
  );
}

/**
 * The option's mock at a readable scale: pinch or buttons from 50 to 400 %, fit, Pick on the
 * strip, and a drag past the page edge to the next or previous option, which never picks.
 */
export function AgendaMockStage(props: {
  readonly option: AgendaOptionV3 | null;
  readonly index: number;
  readonly count: number;
  readonly picked: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly fullScreen: boolean;
  readonly dock: ReactNode;
  readonly onPick: () => void;
  readonly onSwitch: (direction: -1 | 1) => void;
  readonly retry: AgendaActionState;
  readonly onRetry: () => void;
  readonly onFullScreen: (open: boolean) => void;
  readonly toolbar?: ReactNode;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [zooms, setZooms] = useState<Readonly<Record<string, number>>>({});
  const { option } = props;
  const id = option?.id ?? "";
  const mock = option?.mock ?? { state: "none" as const };
  const width = Math.max(1, viewport.width);
  const naturalHeight =
    mock.state === "ready"
      ? htmlRenderRowHeight(htmlRenderFrameHeight(readyRender(mock), width))
      : viewport.height;
  const zoom = zooms[id] ?? STAGE_START_ZOOM;
  const setZoom = (value: number) => setZooms((all) => ({ ...all, [id]: value }));
  const page = { width, height: naturalHeight };
  const controls = (
    <MockZoomBar
      zoom={zoom}
      onStep={(direction) => setZoom(agendaZoomStep(zoom, direction))}
      onToggleFit={() => setZoom(agendaZoomToggleFit(zoom, viewport, page))}
      onFullScreen={props.fullScreen ? undefined : () => props.onFullScreen(true)}
    />
  );
  const frame =
    option && mock.state === "ready" && props.threadId ? (
      <ZoomableFrame
        mock={mock}
        environmentId={props.environmentId}
        threadId={props.threadId}
        zoom={zoom}
        width={width}
        viewport={viewport}
        onZoom={setZoom}
        onSwitch={props.onSwitch}
      />
    ) : option ? (
      <MockPlaceholder
        width={width}
        height={Math.max(120, viewport.height)}
        mock={mock}
        retry={props.retry}
        onRetry={props.onRetry}
      />
    ) : null;
  const body = (
    <View className="flex-1" style={{ backgroundColor: colors.bg }}>
      <View
        className="flex-1"
        onLayout={(event) => setViewport(event.nativeEvent.layout)}
        accessibilityLabel={option?.label}
      >
        {frame}
      </View>
      <View
        className="h-11 flex-row items-center gap-1 border-t px-2"
        style={{ borderColor: colors.line }}
      >
        <View className="h-1 w-10 rounded-full" style={{ backgroundColor: colors.line }}>
          <View
            className="h-1 rounded-full"
            style={{
              width: `${Math.min(100, (viewport.width / Math.max(1, width * zoom)) * 100)}%`,
              backgroundColor: colors.zen,
            }}
          />
        </View>
        <Text numberOfLines={1} className="flex-1" style={{ color: colors.ink, fontSize: 13 }}>
          {option ? `${option.label} (${props.index + 1}/${props.count})` : gt`No options`}
        </Text>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: props.picked }}
          accessibilityLabel={props.picked ? gt`Unpick this option` : gt`Pick this option`}
          className="h-12 w-12 items-center justify-center"
          onPress={props.onPick}
          accessibilityHint={gt`Pick this option`}
        >
          <SymbolView
            name={props.picked ? "checkmark.circle.fill" : "circle"}
            size={22}
            tintColor={props.picked ? colors.mint : colors.muted}
          />
        </Pressable>
        {controls}
      </View>
      {props.dock}
    </View>
  );
  return (
    <>
      {props.fullScreen ? <View className="flex-1" /> : body}
      <Modal
        visible={props.fullScreen}
        animationType="fade"
        supportedOrientations={["portrait", "landscape"]}
        onRequestClose={() => props.onFullScreen(false)}
      >
        <View className="flex-1" style={{ backgroundColor: colors.bg }}>
          <View className="h-[52px] flex-row items-center gap-1 px-1">
            <IconControl icon="xmark" label={gt`Close`} onPress={() => props.onFullScreen(false)} />
            <Text numberOfLines={1} className="flex-1" style={{ color: colors.ink }}>
              {option?.label ?? ""}
            </Text>
            {controls}
          </View>
          {props.fullScreen ? body : null}
        </View>
      </Modal>
    </>
  );
}
