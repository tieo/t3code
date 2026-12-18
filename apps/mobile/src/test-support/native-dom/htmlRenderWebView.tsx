export const htmlRenderRowHeight = (frameHeight: number) => frameHeight + 56;
export function ThreadHtmlRender(props: { render: { attachmentId: string } }) {
  return <div data-mock={props.render.attachmentId} />;
}
