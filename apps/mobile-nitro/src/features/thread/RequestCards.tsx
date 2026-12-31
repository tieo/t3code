import { useAtomValue } from "@effect/atom-react";
import {
  buildPendingUserInputAnswers,
  decisionRecommendation,
  nextMissingQuestion,
  isPendingUserInputOptionSelected,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import { textDirection, withTextDirectionMark } from "@t3tools/shared/textDirection";
import { msg, plural, part as gtPart } from "gt-i18n";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  dismissUserInput,
  respondingRequestsAtom,
  respondToApproval,
  selectUserInputOption,
  setUserInputCustomAnswer,
  submitUserInput,
  userInputDrafts,
  userInputDraftsAtom,
} from "../../state/threadRequests.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TimelineHtmlRender } from "./HtmlRender.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const NOOP_SELECT = () => {};

const NO_LONGER_AVAILABLE = msg(
  "The provider process for this request is no longer available. Interrupt or restart the run to continue.",
);

export function Card(props: { readonly children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{ gap: 10, padding: 16, borderWidth: 1 }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      {props.children}
    </View>
  );
}

export function Eyebrow(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={11} fontWeight="bold" color={theme.secondary}>
      {props.children.toUpperCase()}
    </Text>
  );
}

/** An answered request: a glyph and its one-line outcome. */
export function RequestOutcome(props: {
  readonly icon: string;
  readonly label: string;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        minHeight: 36,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
      }}
    >
      <Icon name={props.icon} size={13} color={theme.iconSubtle} />
      <Text fontSize={14} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
        {props.label}
      </Text>
    </View>
  );
  return props.onPress === undefined ? row : <Pressable onPress={props.onPress}>{row}</Pressable>;
}

// A label aligns to the layout's direction, not its text's; every interface language is left to right.
const textAlignOf = (text: string) => (textDirection(text) === "rtl" ? "end" : undefined);

export function RequestTitle(props: {
  readonly title: string;
  readonly detail?: string;
  readonly singleLine?: boolean;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 4 }}>
      <Text
        fontSize={16}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={props.singleLine ? 1 : 0}
        textAlign={textAlignOf(props.title)}
      >
        {withTextDirectionMark(props.title)}
      </Text>
      {props.detail?.trim() ? (
        <Text
          fontSize={14}
          lineHeight={20}
          color={theme.muted}
          textAlign={textAlignOf(props.detail)}
        >
          {withTextDirectionMark(props.detail)}
        </Text>
      ) : null}
    </View>
  );
}

export function RequestError(props: { readonly message: string | null }) {
  const theme = useTheme();
  return props.message === null ? null : (
    <Text fontSize={14} color={theme.danger}>
      {props.message}
    </Text>
  );
}

export function RequestNote(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={12} lineHeight={17} color={theme.muted}>
      {props.children}
    </Text>
  );
}

/** A single-line field in a request card or sheet. Its text is the caller's to keep. */
export function RequestField(props: {
  readonly placeholder: string;
  readonly defaultValue?: string;
  readonly editable: boolean;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <TextInput
      placeholder={props.placeholder}
      defaultValue={props.defaultValue ?? ""}
      onTextChanged={(change) => props.onChange(change.text)}
      onBeforeTextChange={(edit) => (props.editable ? edit.proposedText : edit.text)}
      layout={{
        height: 48,
        paddingLeft: 14,
        paddingRight: 14,
        borderWidth: 1,
      }}
      style={{
        background: theme.inputBackground,
        cornerRadius: 16,
        borderColor: theme.inputBorder,
      }}
    />
  );
}

/** apps/mobile's PendingApprovalCard: what the agent asks to do and the provider's choices. */
export function PendingApprovalCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { approval } = props;
  const canRememberApproval = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthSettingsWriteScope,
  );
  const responding = useAtomValue(respondingRequestsAtom)[approval.requestId] === true;
  const [explanationOpen, setExplanationOpen] = useState(false);
  const options: ReadonlyArray<ProviderApprovalOption> = approval.options ?? [
    { decision: "accept", label: m(msg("Allow once")) },
    { decision: "acceptForSession", label: m(msg("Allow session")) },
    {
      decision: "decline",
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
  ];
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = approval.responseCapability === "live";
  const { pushHooks } = approval;
  const detail = !pushHooks && approval.detail ? approvalTextParts(approval.detail) : null;
  const detailText = (parts: ReadonlyArray<{ readonly text: string }>) =>
    parts.map((part) => part.text).join("");
  return (
    <Card>
      <Eyebrow>{m(msg("Approval needed"))}</Eyebrow>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
        {pushHooks ? m(PUSH_HOOKS_APPROVAL_QUESTION) : (approval.appName ?? approval.requestKind)}
      </Text>
      {pushHooks ? (
        <View layout={{ gap: 6 }}>
          {pushHooksApprovalRows(pushHooks, m).map((row) => (
            <View key={`${row.label}:${row.code}`} layout={{ gap: 2 }}>
              <Text fontSize={12} color={theme.muted}>
                {row.label}
              </Text>
              <Text fontSize={14} lineHeight={20} color={theme.foreground}>
                {row.name ? `${row.name}  ${row.code}` : row.code}
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll text={detailText(detail.parts)} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
                {m(
                  msg`${plural({ count: detail.hiddenLength }, { one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`, other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.` })} The text ends with:`,
                )}
              </Text>
              <ApprovalTextScroll text={detailText(detail.tail)} />
            </>
          ) : null}
        </>
      ) : null}
      {approval.reason ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {approval.reason}
        </Text>
      ) : null}
      {approval.fullAccessOverride ? (
        <Pressable onPress={() => setExplanationOpen((open) => !open)} layout={{ gap: 4 }}>
          <Text fontSize={12} fontWeight="bold" color={theme.secondary}>
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text fontSize={12} lineHeight={18} color={theme.muted}>
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      {warning ? (
        <Text fontSize={12} lineHeight={18} color={theme.warningForeground}>
          {warning}
        </Text>
      ) : null}
      <View layout={{ gap: 8 }}>
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .map((option) => (
            <Button
              key={option.decision}
              label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
              tone={
                option.decision === "accept"
                  ? "primary"
                  : option.decision === "decline"
                    ? "danger"
                    : "secondary"
              }
              disabled={!canRespond || responding || !props.canOperate}
              onPress={() =>
                void respondToApproval(props.threadRef, approval.requestId, option.decision)
              }
              fullWidth
            />
          ))}
      </View>
      {props.canOperate ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("This connection cannot respond to approvals."))}
        </Text>
      )}
    </Card>
  );
}

function ApprovalTextScroll(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, maxHeight: 160 }}
    >
      <ScrollViewContent>
        <Text fontSize={14} lineHeight={20} color={theme.secondary}>
          {props.text}
        </Text>
      </ScrollViewContent>
    </ScrollView>
  );
}

export function StopOverlay(props: { readonly onStop: () => void }) {
  const m = useMessages();
  return (
    <MenuOverlay
      items={[]}
      onSelect={NOOP_SELECT}
      accessibilityTitle={m(msg({ context: "verb, button" })`Stop`)}
      onPress={props.onStop}
    />
  );
}

export function PendingUserInputCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
  readonly questionIndex: number;
  readonly onQuestion: (index: number) => void;
  readonly onSubmit?: () => Promise<unknown>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { request } = props;
  const [customAnswerQuestion, setCustomAnswerQuestion] = useState<string | null>(null);
  const visible = request.questions.slice(props.questionIndex, props.questionIndex + 1);
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), props.threadRef, request);
  const responding = useAtomValue(respondingRequestsAtom)[request.requestId] === true;
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const canRespond = request.responseCapability !== "not_resumable";
  const disabled = !props.canOperate || !canRespond || responding;
  const missing = nextMissingQuestion(request.questions, drafts, props.questionIndex);
  const submit = props.onSubmit ?? (() => submitUserInput(props.threadRef, request));
  const active = request.questions[props.questionIndex];
  const showSubmit =
    !active?.decision ||
    active.multiSelect ||
    active.options.length === 0 ||
    customAnswerQuestion === active.id ||
    Boolean(drafts[active.id]?.customAnswer);
  return (
    <View layout={{ flex: 1, gap: 8 }}>
      {canRespond ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(NO_LONGER_AVAILABLE)}
        </Text>
      )}
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        layout={{ flex: 1 }}
      >
        <ScrollViewContent layout={{ gap: 10 }}>
          {visible.map((question) => {
            const draft = drafts[question.id];
            const recommendation = decisionRecommendation(question);
            const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
            return (
              <View key={question.id} layout={{ gap: 8, paddingTop: 4 }}>
                <MessageMarkdown threadRef={props.threadRef} text={question.question} />
                {!question.decision &&
                question.header.trim() &&
                question.header.trim() !== question.question.trim() ? (
                  <Text fontSize={14} fontWeight="medium" color={theme.secondary}>
                    {question.header}
                  </Text>
                ) : null}
                {question.decision ? (
                  <MessageMarkdown threadRef={props.threadRef} text={question.decision.context} />
                ) : null}
                {question.decision?.htmlRender ? (
                  <TimelineHtmlRender
                    decision
                    key={question.decision.htmlRender.attachmentId}
                    canQuote={false}
                    citeItemId={undefined}
                    environmentId={props.threadRef.environmentId}
                    threadId={props.threadRef.threadId}
                    render={question.decision.htmlRender}
                  />
                ) : null}
                {hint ? (
                  <Text fontSize={14} color={theme.secondary}>
                    {hint}
                  </Text>
                ) : null}
                <GroupedSection>
                  {question.options.map((option, index) => {
                    const direct = question.decision !== undefined && !question.multiSelect;
                    const value = option.value ?? option.label.trim();
                    const selected = isPendingUserInputOptionSelected(question, draft, value);
                    const description =
                      option.description !== option.label ? option.description : undefined;
                    const title = [option.label, description].filter(Boolean).join(", ");
                    const isRecommendation =
                      recommendation !== undefined && index + 1 === recommendation.choice;
                    const accessibleTitle = isRecommendation
                      ? `${title}, ${m(msg`Recommended ${{ percent: recommendation.confidence }} %`)}`
                      : title;
                    const selection = selected
                      ? m(msg`${{ title: accessibleTitle }} (selected)`)
                      : m(msg`${{ title: accessibleTitle }} (not selected)`);
                    return (
                      <View
                        key={value}
                        layout={direct ? { marginBottom: 8, borderWidth: 1 } : {}}
                        style={
                          direct
                            ? {
                                background: theme.cardAlt,
                                cornerRadius: 12,
                                borderColor: isRecommendation
                                  ? theme.primaryText
                                  : theme.inputBorder,
                              }
                            : {}
                        }
                      >
                        <View
                          layout={{
                            flexDirection: "row",
                            alignItems: "center",
                            minHeight: 56,
                            gap: 12,
                            paddingLeft: 16,
                            paddingRight: 16,
                            paddingTop: 12,
                            paddingBottom: 12,
                          }}
                          style={{ opacity: disabled ? 0.45 : 1 }}
                        >
                          <View layout={{ flex: 1, gap: 2 }}>
                            <View
                              layout={{
                                flexDirection: "row",
                                flexWrap: "wrap",
                                alignItems: "center",
                                gap: 8,
                              }}
                            >
                              <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                                {question.decision && !direct
                                  ? `${index + 1}. ${option.label}`
                                  : option.label}
                              </Text>
                              {isRecommendation ? (
                                <View
                                  layout={{
                                    paddingLeft: 6,
                                    paddingRight: 6,
                                    paddingTop: 2,
                                    paddingBottom: 2,
                                  }}
                                  style={{ background: theme.subtle, cornerRadius: 6 }}
                                >
                                  <Text fontSize={12} fontWeight="bold" color={theme.primaryText}>
                                    {`${recommendation.confidence} %`}
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                            {description ? (
                              <Text
                                fontSize={14}
                                lineHeight={20}
                                color={theme.secondary}
                                numberOfLines={0}
                              >
                                {description}
                              </Text>
                            ) : null}
                            {isRecommendation ? (
                              <Text
                                fontSize={14}
                                lineHeight={20}
                                color={theme.secondary}
                                numberOfLines={0}
                              >
                                {recommendation.reason}
                              </Text>
                            ) : null}
                          </View>
                          <View layout={{ width: 24, alignItems: "center" }}>
                            {selected || direct ? (
                              <Icon
                                name={direct ? "arrow.right" : "checkmark"}
                                size={18}
                                color={theme.primaryText}
                              />
                            ) : null}
                          </View>
                          {disabled ? null : (
                            <MenuOverlay
                              items={[]}
                              onSelect={NOOP_SELECT}
                              accessibilityTitle={
                                direct
                                  ? accessibleTitle
                                  : hint
                                    ? [selection, hint].join(". ")
                                    : selection
                              }
                              onPress={() => {
                                if (!direct || !selected)
                                  selectUserInputOption(props.threadRef, request, question, value);
                                if (!direct) return;
                                const nextDrafts = selected
                                  ? drafts
                                  : {
                                      ...drafts,
                                      [question.id]: togglePendingUserInputOptionSelection(
                                        question,
                                        draft,
                                        value,
                                      ),
                                    };
                                const next = nextMissingQuestion(
                                  request.questions,
                                  nextDrafts,
                                  props.questionIndex,
                                );
                                if (next === null) void submit();
                                else props.onQuestion(next);
                              }}
                            />
                          )}
                        </View>
                        {option.preview ? (
                          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
                            <MessageMarkdown threadRef={props.threadRef} text={option.preview} />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </GroupedSection>
                {question.allowCustomAnswer !== false &&
                question.decision &&
                !question.multiSelect &&
                question.options.length > 0 &&
                customAnswerQuestion !== question.id &&
                !draft?.customAnswer ? (
                  <Button
                    label={m(msg("Your own answer"))}
                    tone="text"
                    onPress={() => setCustomAnswerQuestion(question.id)}
                  />
                ) : question.allowCustomAnswer !== false ? (
                  <TextInput
                    multiline
                    defaultValue={draft?.customAnswer ?? ""}
                    placeholder={
                      question.decision
                        ? draft?.selectedOptionValues?.length
                          ? m(msg("Add a note"))
                          : m(msg("Your own answer"))
                        : question.options.length === 0
                          ? m(msg("Type your answer"))
                          : m(msg("Or type a custom answer"))
                    }
                    onTextChanged={(change) =>
                      setUserInputCustomAnswer(props.threadRef, request, question, change.text)
                    }
                    layout={{
                      minHeight: 48,
                      maxHeight: 140,
                      height: undefined,
                      paddingLeft: 14,
                      paddingRight: 14,
                      paddingTop: 12,
                      paddingBottom: 12,
                      borderWidth: 1,
                    }}
                    style={{
                      background: theme.inputBackground,
                      cornerRadius: 16,
                      borderColor: theme.inputBorder,
                    }}
                  />
                ) : null}
              </View>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      {showSubmit ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View layout={{ flex: 1 }}>
            <Button
              label={
                missing !== null && missing !== props.questionIndex
                  ? m(msg("Next question"))
                  : request.questions.length === 1
                    ? m(msg("Submit answer"))
                    : m(msg("Submit answers"))
              }
              fullWidth
              tone={answers ? "primary" : "secondary"}
              disabled={!props.canOperate || disabled || missing === props.questionIndex}
              onPress={() => (missing === null ? void submit() : props.onQuestion(missing))}
            />
          </View>
        </View>
      ) : null}
      {request.dismissible ? (
        <Button
          label={m(msg("Dismiss without answering"))}
          tone="text"
          fullWidth
          disabled={responding}
          onPress={() => void dismissUserInput(props.threadRef, request)}
        />
      ) : null}
      {props.canOperate ? null : (
        <Text fontSize={12} color={theme.tertiary}>
          {m(msg("This connection cannot submit answers."))}
        </Text>
      )}
    </View>
  );
}
