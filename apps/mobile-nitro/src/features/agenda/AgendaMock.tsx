import type { AgendaMockV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { refreshAssetUrl, useAssetUrlState } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";
import { htmlRenderResource } from "../thread/HtmlRender.tsx";
import { useHtmlRenderTheme } from "../thread/htmlRenderTheme.ts";
import { ZOOM_MAX, ZOOM_MIN, zoomBy } from "./agendaStage.ts";
import { mockPageScript, parseMockPageMessage } from "./mockPageScript.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** One option's mock: the live page at the stage's zoom, or its missing reason with Retry. */
export function MockFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly mock: AgendaMockV3;
  readonly percent: number;
  readonly onRetry: () => void;
  readonly retrying?: boolean;
  /** The page pinched to this percent. */
  readonly onZoom: (percent: number) => void;
  /** A drag past the page edge asks for the neighbouring option. */
  readonly onEdge: (direction: "next" | "previous") => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { mock } = props;
  const resource =
    mock.state === "ready" ? htmlRenderResource(mock.attachmentId, mock.title) : null;
  const asset = useAssetUrlState(
    props.environmentId,
    resource ?? {
      _tag: "attachment",
      attachmentId: "",
      fileName: "",
      mimeType: "text/html",
      disposition: "inline",
    },
  );
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const run = useRef<RunScript | null>(null);
  const percent = useRef(props.percent);
  if (resource !== null && uri === null && asset._tag === "Success") setUri(asset.url);
  useEffect(() => {
    percent.current = props.percent;
    run.current?.(mockPageScript(props.percent));
  }, [props.percent]);
  useHtmlRenderTheme();

  const note = (icon: string, text: string, retry?: () => void) => (
    <View
      layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}
    >
      <Icon name={icon} size={24} color={theme.muted} />
      <Text color={theme.secondary} fontSize={14} textAlign="center">
        {text}
      </Text>
      {retry && <Button label={m(msg("Retry"))} compact onPress={retry} />}
    </View>
  );

  if (props.retrying === true)
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator />
      </View>
    );
  if (mock.state === "none") return note("doc", m(msg("No mock")));
  if (mock.state === "missing") return note("exclamationmark.triangle", mock.reason, props.onRetry);
  if (failed !== null)
    return note("exclamationmark.triangle", failed, () => {
      setFailed(null);
      void refreshAssetUrl(props.environmentId, resource!).then((next) => {
        if (next !== null) setUri(next);
        setAttempt((n) => n + 1);
      });
    });
  if (uri === null || mock.state === "loading")
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator />
      </View>
    );
  return (
    <WebView
      key={`${uri}:${attempt}`}
      layout={{ flex: 1 }}
      source={{ url: uri }}
      opensLinksExternally
      injectedScript={mockPageScript(props.percent)}
      onMessage={(data) => {
        const message = parseMockPageMessage(data);
        if (message?.t === "zoom") props.onZoom(message.percent);
        else if (message?.t === "edge") props.onEdge(message.dir);
      }}
      onAttach={(_post, runScript) => {
        run.current = runScript;
        runScript(mockPageScript(percent.current));
        return () => {
          run.current = null;
        };
      }}
      onLoadError={(status, description) => setFailed(description || String(status))}
      onTerminate={() => setAttempt((n) => n + 1)}
    />
  );
}

/** The 44 dp strip under the stage: option label with its Pick circle, zoom out, percent, zoom in, full screen. */
export function StageStrip(props: {
  readonly label: string;
  readonly picked: boolean;
  readonly percent: number;
  readonly onPick: () => void;
  readonly onZoom: (percent: number) => void;
  readonly onFit: () => void;
  readonly onFullScreen: () => void;
  readonly onTip: (text: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const button = (icon: string, label: string, onPress: () => void, disabled = false) => (
    <Pressable
      onPress={() => {
        if (!disabled) onPress();
      }}
      onLongPress={() => props.onTip(label)}
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      style={{ opacity: disabled ? 0.4 : 1 }}
    >
      <Icon name={icon} size={18} color={theme.foreground} />
    </Pressable>
  );
  return (
    <View
      layout={{ height: 44, flexDirection: "row", alignItems: "center", paddingHorizontal: 8 }}
      style={{ background: theme.card }}
    >
      <Pressable
        onPress={props.onPick}
        onLongPress={() =>
          props.onTip(props.picked ? m(msg("Unpick this option")) : m(msg("Pick this option")))
        }
        layout={{ flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <Icon
          name={props.picked ? "checkmark.circle.fill" : "circle"}
          size={20}
          color={props.picked ? theme.done : theme.muted}
        />
        <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flexShrink: 1 }}>
          {props.label}
        </Text>
      </Pressable>
      {button(
        "minus",
        m(msg("Zoom out")),
        () => props.onZoom(zoomBy(props.percent, -1)),
        props.percent <= ZOOM_MIN,
      )}
      <Pressable
        onPress={props.onFit}
        onLongPress={() => props.onTip(m(msg("Fit the whole page")))}
        layout={{ minWidth: 48, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Text fontSize={13} color={theme.foreground}>{`${props.percent} %`}</Text>
      </Pressable>
      {button(
        "plus",
        m(msg("Zoom in")),
        () => props.onZoom(zoomBy(props.percent, 1)),
        props.percent >= ZOOM_MAX,
      )}
      {button("arrow.up.left.and.arrow.down.right", m(msg("Full screen")), props.onFullScreen)}
    </View>
  );
}
