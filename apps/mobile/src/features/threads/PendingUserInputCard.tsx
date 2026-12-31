import { hasThreadLinks, parseThreadLinkHref, threadLinkRefs } from "@t3tools/shared/threadLinks";
import { useState } from "react";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import { useMarkdownImageSource } from "../../native/useMarkdownImageSource";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useOpenLinkedThread } from "./useOpenLinkedThread";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { Button } from "../../components/ui/Button";
import { QuestionVisual } from "./HtmlRenderWebView";
import { QuestionAttachments } from "./QuestionAttachments";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  buildPendingUserInputAnswers,
  decisionRecommendation,
  togglePendingUserInputOptionSelection,
  isPendingUserInputOptionSelected,
  nextMissingQuestion,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  readonly questionIndex: number;
  readonly onQuestion: (index: number) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: (
    answers?: NonNullable<PendingUserInputCardProps["answers"]>,
  ) => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

export function CardMarkdown(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection?: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const linkedEnvironmentIds = hasThreadLinks(props.markdown)
    ? threadLinkRefs(props.markdown, props.environmentId).map((ref) => ref.environmentId)
    : [];
  const markdown = useLiveThreadLinkLabels(
    props.markdown,
    props.environmentId,
    useLinkedEnvironments(
      hasThreadLinks(props.markdown) ? props.environmentId : null,
      linkedEnvironmentIds,
    ),
  );
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openThread = useOpenLinkedThread();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const resolveImageSource = useMarkdownImageSource({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: props.workspaceRoot,
  });
  const openLink = (href: string, imageEmbed = false) => {
    const threadLink = parseThreadLinkHref(href);
    if (threadLink) {
      openThread({
        environmentId: threadLink.environmentId ?? String(props.environmentId),
        threadId: threadLink.threadId,
      });
      return;
    }
    const media = resolveMarkdownMediaPreview(href, {
      environmentId: props.environmentId,
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
      imageEmbed,
    });
    if (media && media.kind !== "file" && media.kind !== "video") {
      setPreview(media.source);
      return;
    }
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        projectPanelPath(resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path),
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <>
      <SelectableMarkdownText
        markdown={markdown}
        textStyle={styles.nativeTextStyle}
        writingDirection={markdownProseDirection(markdown)}
        // Android's renderer aligns relative to each paragraph's direction.
        textAlign={
          Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
        }
        resolveImageSource={resolveImageSource}
        onImagePress={(href) => openLink(href, true)}
        onLinkPress={(href) => openLink(href)}
        preserveSoftBreaks={props.preserveSoftBreaks}
      />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const count = props.pendingUserInput.questions.length;
  const missing = nextMissingQuestion(
    props.pendingUserInput.questions,
    props.drafts,
    props.questionIndex,
  );
  const currentQuestion = props.pendingUserInput.questions[props.questionIndex];
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const responseDisabled = !props.canOperateThread || !canRespond || isResponding;
  const setDirection = markdownFieldsDirection(
    props.pendingUserInput.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );

  const renderPrompt = (question: ThreadUserInputQuestion) => {
    return (
      <>
        <CardMarkdown
          markdown={question.question}
          environmentId={props.environmentId}
          threadId={props.threadId}
          workspaceRoot={props.workspaceRoot}
          setDirection={setDirection}
          preserveSoftBreaks
        />
        {!question.decision &&
        question.header.trim() &&
        question.header.trim() !== question.question.trim() ? (
          <Text
            textRole="footnote"
            className="font-t3-medium text-foreground-secondary"
            style={proseDirectionStyle(question.header, setDirection)}
          >
            {question.header}
          </Text>
        ) : null}
        {question.decision ? (
          <CardMarkdown
            markdown={question.decision.context}
            environmentId={props.environmentId}
            threadId={props.threadId}
            workspaceRoot={props.workspaceRoot}
            setDirection={setDirection}
            preserveSoftBreaks
          />
        ) : null}
        {question.decision?.htmlRender ? (
          <QuestionVisual
            environmentId={props.environmentId}
            threadId={props.threadId}
            render={question.decision.htmlRender}
          />
        ) : null}
        {question.multiSelect ? (
          <Text textRole="footnote" className="text-foreground-secondary">
            <T>Select all that apply</T>
          </Text>
        ) : null}
      </>
    );
  };
  const [customAnswerQuestion, setCustomAnswerQuestion] = useState<string | null>(null);
  const renderChoices = (question: ThreadUserInputQuestion) => {
    const draft = props.drafts[question.id];
    const recommendation = decisionRecommendation(question);
    const direct = question.decision !== undefined && !question.multiSelect;
    return (
      <>
        <ListSection>
          {question.options.map((option, index) => {
            const optionValue = option.value ?? option.label.trim();
            const selected = isPendingUserInputOptionSelected(question, draft, optionValue);
            const description =
              option.description !== option.label ? option.description : undefined;
            const isRecommendation =
              recommendation !== undefined && index + 1 === recommendation.choice;
            return (
              <View
                key={optionValue}
                className={
                  direct
                    ? "mb-2 rounded-xl border border-border-subtle bg-card"
                    : index > 0
                      ? "border-t border-border-subtle"
                      : undefined
                }
              >
                <Pressable
                  accessibilityRole={
                    direct ? "button" : question.multiSelect ? "checkbox" : "radio"
                  }
                  accessibilityState={
                    direct
                      ? { disabled: responseDisabled }
                      : { checked: selected, disabled: responseDisabled }
                  }
                  disabled={responseDisabled}
                  className={cn(
                    "min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle",
                    responseDisabled && "opacity-45",
                  )}
                  onPress={() => {
                    if (!direct || !selected) {
                      props.onSelectOption(props.pendingUserInput.requestId, question, optionValue);
                    }
                    if (!direct) return;
                    const nextDrafts = selected
                      ? props.drafts
                      : {
                          ...props.drafts,
                          [question.id]: togglePendingUserInputOptionSelection(
                            question,
                            draft,
                            optionValue,
                          ),
                        };
                    const next = nextMissingQuestion(
                      props.pendingUserInput.questions,
                      nextDrafts,
                      props.questionIndex,
                    );
                    if (next !== null) props.onQuestion(next);
                    else {
                      const answers = buildPendingUserInputAnswers(
                        props.pendingUserInput.questions,
                        nextDrafts,
                      );
                      if (answers) void props.onSubmit(answers);
                    }
                  }}
                >
                  <View className="min-w-0 flex-1 gap-0.5">
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Text textRole="body" style={proseDirectionStyle(option.label, setDirection)}>
                        {question.decision && !direct ? `${index + 1}. ` : ""}
                        {option.label}
                      </Text>
                      {isRecommendation ? (
                        <View className="rounded-md bg-primary/10 px-1.5 py-0.5">
                          <Text
                            accessibilityLabel={gt`Recommended ${{ percent: recommendation.confidence }} %`}
                            textRole="footnote"
                            className="font-t3-semibold text-primary-text"
                          >
                            {`${recommendation.confidence} %`}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {description ? (
                      <Text
                        textRole="footnote"
                        className="text-foreground-secondary"
                        style={proseDirectionStyle(description, setDirection)}
                      >
                        {description}
                      </Text>
                    ) : null}
                    {isRecommendation ? (
                      <Text textRole="footnote" className="text-foreground-secondary">
                        {recommendation.reason}
                      </Text>
                    ) : null}
                  </View>
                  <View
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    className="size-6 items-center justify-center"
                  >
                    {selected || direct ? (
                      <SymbolView
                        name={direct ? "arrow.right" : "checkmark"}
                        size={18}
                        tintColorClassName="accent-primary-text"
                        type="monochrome"
                        weight="semibold"
                      />
                    ) : null}
                  </View>
                </Pressable>
                {option.preview ? (
                  <View className="px-4 pb-3">
                    <CardMarkdown
                      markdown={option.preview}
                      environmentId={props.environmentId}
                      threadId={props.threadId}
                      workspaceRoot={props.workspaceRoot}
                      setDirection={setDirection}
                      preserveSoftBreaks
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </ListSection>
        {question.allowCustomAnswer !== false &&
        direct &&
        question.options.length > 0 &&
        customAnswerQuestion !== question.id &&
        !draft?.customAnswer ? (
          <Button
            label={gt`Your own answer`}
            tone="text"
            onPress={() => setCustomAnswerQuestion(question.id)}
          />
        ) : question.allowCustomAnswer !== false ? (
          <QuestionAttachments
            environmentId={props.environmentId}
            threadId={props.threadId}
            key={`${props.pendingUserInput.requestId}:${question.id}`}
            requestId={props.pendingUserInput.requestId}
            question={question}
            questions={props.pendingUserInput.questions}
            disabled={responseDisabled}
            placeholder={
              question.decision
                ? draft?.selectedOptionValues?.length
                  ? gt`Add a note`
                  : gt`Your own answer`
                : question.options.length === 0
                  ? gt`Type your answer`
                  : gt`Or type a custom answer`
            }
            value={draft?.customAnswer ?? ""}
            onChangeText={(value) =>
              props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
            }
          />
        ) : null}
      </>
    );
  };
  if (!currentQuestion) return null;
  return (
    <View className="flex-1 gap-2.5">
      <ScrollView
        bounces={false}
        className="min-h-0"
        contentContainerClassName="gap-2.5 pb-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flex: 1 }}
      >
        {!canRespond ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        ) : null}
        {renderPrompt(currentQuestion)}
        <View
          className={
            currentQuestion.decision && !currentQuestion.multiSelect
              ? "gap-2"
              : "gap-2 rounded-xl bg-card-alt p-2"
          }
        >
          {renderChoices(currentQuestion)}
        </View>
      </ScrollView>
      {currentQuestion.decision &&
      !currentQuestion.multiSelect &&
      currentQuestion.options.length > 0 &&
      customAnswerQuestion !== currentQuestion.id &&
      !props.drafts[currentQuestion.id]?.customAnswer ? null : (
        <View className="flex-row items-center gap-3">
          <View className="min-w-0 flex-1">
            <Button
              label={
                missing !== null && missing !== props.questionIndex
                  ? gt`Next question`
                  : count === 1
                    ? gt`Submit answer`
                    : gt`Submit answers`
              }
              fullWidth
              tone={props.answers ? "primary" : "secondary"}
              disabled={
                !props.canOperateThread || responseDisabled || missing === props.questionIndex
              }
              onPress={() => (missing === null ? void props.onSubmit() : props.onQuestion(missing))}
            />
          </View>
        </View>
      )}
      {props.pendingUserInput.dismissible ? (
        <Button
          label={gt`Dismiss without answering`}
          tone="text"
          disabled={isResponding}
          onPress={() => void props.onDismiss()}
        />
      ) : null}
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-tertiary">
          <T>This connection cannot submit answers.</T>
        </Text>
      ) : null}
    </View>
  );
}
