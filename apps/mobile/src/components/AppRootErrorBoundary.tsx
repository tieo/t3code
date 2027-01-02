import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import {
  createRootRecoveryBudget,
  formatRootFailureSummary,
  type RootRecoveryBudget,
  type RootRecoveryDecision,
} from "@t3tools/client-runtime/rootRecovery";
import { Component, Fragment, type ReactNode } from "react";
import {
  Appearance,
  Pressable,
  ScrollView,
  Text,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";

export interface RootErrorReportInfo {
  readonly source: "render" | "startup";
  readonly action: RootRecoveryDecision["action"];
  readonly attempt: number;
  readonly componentStack?: string;
}

export interface AppRootErrorBoundaryProps {
  readonly children?: ReactNode;
  readonly startupError?: unknown;
  readonly onRetryStartup?: () => void;
  readonly budget?: RootRecoveryBudget;
  readonly reportError?: (error: unknown, info: RootErrorReportInfo) => void;
  readonly hideSplash?: () => void;
  readonly scheduleRecovery?: (run: () => void) => () => void;
}

interface AppRootErrorBoundaryState {
  readonly phase: "ok" | "recovering" | "fallback";
  readonly error: unknown;
  readonly recoveryKey: number;
  readonly handledStartupError: unknown;
}

function defaultReportError(error: unknown, info: RootErrorReportInfo): void {
  try {
    reportClientError({
      kind: info.source === "startup" ? "root-startup-error" : "root-render-error",
      level: "error",
      error,
      tags: {
        recovery: info.action,
        attempt: String(info.attempt),
      },
      ...(info.componentStack ? { extra: { componentStack: info.componentStack } } : {}),
    });
  } catch {
    // Best effort: reporting must never rethrow inside the root boundary.
  }
}

function defaultHideSplash(): void {}

function defaultScheduleRecovery(run: () => void): () => void {
  const timer = setTimeout(run, 0);
  return () => clearTimeout(timer);
}

/**
 * Last-resort boundary around the entire mobile app. An uncaught render or startup error outside
 * screen boundaries would otherwise unmount the React root and leave Android stuck on a blank
 * window background. Transient failures remount the tree automatically; repeated failures within
 * the recovery window fall back to a dependency-free reload screen.
 */
export class AppRootErrorBoundary extends Component<
  AppRootErrorBoundaryProps,
  AppRootErrorBoundaryState
> {
  private readonly budget: RootRecoveryBudget;
  private cancelScheduledRecovery: (() => void) | null = null;

  constructor(props: AppRootErrorBoundaryProps) {
    super(props);
    this.budget = props.budget ?? createRootRecoveryBudget();
    this.state = {
      phase: props.startupError === undefined ? "ok" : "recovering",
      error: props.startupError ?? null,
      recoveryKey: 0,
      handledStartupError: undefined,
    };
  }

  static getDerivedStateFromError(error: unknown): Partial<AppRootErrorBoundaryState> {
    return { phase: "recovering", error };
  }

  override componentDidMount(): void {
    if (this.props.startupError !== undefined) {
      this.handleFailure(this.props.startupError, "startup");
    }
  }

  override componentDidUpdate(prevProps: AppRootErrorBoundaryProps): void {
    if (
      this.props.startupError !== undefined &&
      this.props.startupError !== prevProps.startupError &&
      this.props.startupError !== this.state.handledStartupError
    ) {
      this.handleFailure(this.props.startupError, "startup");
    }
  }

  override componentWillUnmount(): void {
    this.cancelScheduledRecovery?.();
    this.cancelScheduledRecovery = null;
  }

  override componentDidCatch(error: unknown, info: { readonly componentStack?: string }): void {
    this.handleFailure(error, "render", info.componentStack);
  }

  private handleFailure(
    error: unknown,
    source: "render" | "startup",
    componentStack?: string,
  ): void {
    (this.props.hideSplash ?? defaultHideSplash)();
    const decision = this.budget.recordFailure();
    (this.props.reportError ?? defaultReportError)(error, {
      source,
      action: decision.action,
      attempt: decision.attempt,
      ...(componentStack ? { componentStack } : {}),
    });

    this.cancelScheduledRecovery?.();
    this.cancelScheduledRecovery = null;

    if (decision.action === "auto-recover") {
      this.setState((prev) => ({
        phase: "recovering",
        error,
        handledStartupError: source === "startup" ? error : prev.handledStartupError,
      }));
      const schedule = this.props.scheduleRecovery ?? defaultScheduleRecovery;
      this.cancelScheduledRecovery = schedule(() => {
        this.cancelScheduledRecovery = null;
        if (source === "startup") {
          this.props.onRetryStartup?.();
        }
        this.setState((prev) => ({
          phase: "ok",
          error: null,
          recoveryKey: prev.recoveryKey + 1,
        }));
      });
      return;
    }

    this.setState((prev) => ({
      phase: "fallback",
      error,
      handledStartupError: source === "startup" ? error : prev.handledStartupError,
    }));
  }

  private readonly handleManualReload = (): void => {
    this.cancelScheduledRecovery?.();
    this.cancelScheduledRecovery = null;
    this.budget.reset();
    if (this.props.startupError !== undefined) {
      this.props.onRetryStartup?.();
    }
    this.setState((prev) => ({
      phase: "ok",
      error: null,
      recoveryKey: prev.recoveryKey + 1,
    }));
  };

  override render(): ReactNode {
    const dark = Appearance?.getColorScheme?.() !== "light";
    if (this.state.phase === "recovering") {
      return (
        <View
          accessibilityRole="progressbar"
          style={[styles.recovering, dark ? styles.bgDark : styles.bgLight]}
        />
      );
    }

    if (this.state.phase === "fallback") {
      return (
        <RootRecoveryFallback
          dark={dark}
          summary={formatRootFailureSummary(this.state.error)}
          onReload={this.handleManualReload}
        />
      );
    }

    return <Fragment key={this.state.recoveryKey}>{this.props.children}</Fragment>;
  }
}

function RootRecoveryFallback(props: {
  readonly dark: boolean;
  readonly summary: string;
  readonly onReload: () => void;
}) {
  const { dark, summary, onReload } = props;
  return (
    <ScrollView
      style={dark ? styles.bgDark : styles.bgLight}
      contentContainerStyle={styles.container}
    >
      <View style={styles.card}>
        <Text
          accessibilityRole="header"
          style={[styles.title, dark ? styles.textDark : styles.textLight]}
        >
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- renders outside I18nProvider when the app or its catalogs fail */}
          T3 Code ran into a problem
        </Text>
        <Text style={[styles.subtitle, dark ? styles.mutedDark : styles.mutedLight]}>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- renders outside I18nProvider when the app or its catalogs fail */}
          Automatic recovery could not clear the error. Reload to start fresh.
        </Text>
        <Text selectable style={[styles.details, dark ? styles.detailsDark : styles.detailsLight]}>
          {summary}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={onReload}
          style={({ pressed }) => [
            styles.button,
            dark ? styles.buttonDark : styles.buttonLight,
            pressed ? styles.buttonPressed : null,
          ]}
        >
          <Text style={[styles.buttonText, dark ? styles.buttonTextDark : styles.buttonTextLight]}>
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- renders outside I18nProvider when the app or its catalogs fail */}
            Reload app
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = {
  recovering: {
    flex: 1,
  } satisfies ViewStyle,
  bgDark: {
    flex: 1,
    backgroundColor: "#0a0a0a",
  } satisfies ViewStyle,
  bgLight: {
    flex: 1,
    backgroundColor: "#fcfcfc",
  } satisfies ViewStyle,
  container: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 24,
    paddingVertical: 48,
  } satisfies ViewStyle,
  card: {
    width: "100%",
    maxWidth: 360,
    alignItems: "center",
    gap: 14,
  } satisfies ViewStyle,
  title: {
    fontSize: 20,
    fontWeight: "700",
    textAlign: "center",
  } satisfies TextStyle,
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  } satisfies TextStyle,
  details: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: "center",
  } satisfies TextStyle,
  textDark: {
    color: "#f4f4f5",
  } satisfies TextStyle,
  textLight: {
    color: "#18181b",
  } satisfies TextStyle,
  mutedDark: {
    color: "#a1a1aa",
  } satisfies TextStyle,
  mutedLight: {
    color: "#52525b",
  } satisfies TextStyle,
  detailsDark: {
    color: "#f87171",
  } satisfies TextStyle,
  detailsLight: {
    color: "#b91c1c",
  } satisfies TextStyle,
  button: {
    marginTop: 6,
    width: "100%",
    minHeight: 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
  } satisfies ViewStyle,
  buttonDark: {
    backgroundColor: "#f4f4f5",
  } satisfies ViewStyle,
  buttonLight: {
    backgroundColor: "#18181b",
  } satisfies ViewStyle,
  buttonPressed: {
    opacity: 0.8,
  } satisfies ViewStyle,
  buttonText: {
    fontSize: 15,
    fontWeight: "600",
  } satisfies TextStyle,
  buttonTextDark: {
    color: "#09090b",
  } satisfies TextStyle,
  buttonTextLight: {
    color: "#fafafa",
  } satisfies TextStyle,
};
