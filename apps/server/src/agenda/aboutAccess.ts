/**
 * Whether a thread may attach what it tells the user to an open item: the item's own threads,
 * or a thread of the same project as one of them. A thread elsewhere may not reach into another
 * project's requests.
 */
export function mayAnswerAbout(input: {
  readonly callerThreadId: string;
  readonly item: { readonly askerThreadId: string; readonly ownerThreadId: string };
  readonly projectOf: (threadId: string) => string | null;
}): boolean {
  const { callerThreadId, item, projectOf } = input;
  if (callerThreadId === item.askerThreadId || callerThreadId === item.ownerThreadId) return true;
  const callerProject = projectOf(callerThreadId);
  if (callerProject === null) return false;
  return (
    projectOf(item.askerThreadId) === callerProject ||
    projectOf(item.ownerThreadId) === callerProject
  );
}
