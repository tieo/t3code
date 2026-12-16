/**
 * Gradle packages the fonts under the names Nitro computes from their content.
 * Passing millions of numeric literals through Hermes during Fast Refresh can
 * exhaust the device before the first screen mounts.
 */
export default function androidDevelopmentAssets(context: {
  readonly platform?: string;
  readonly mode: string;
}) {
  if (context.mode !== "development" || context.platform !== "android") return null;
  let hot = false;
  return {
    name: "t3-android-development-assets",
    options(input: { readonly experimental?: { readonly devMode?: unknown } }) {
      hot = !!input.experimental?.devMode;
    },
    // Catalogs are imported on demand. Keep each one as data until its locale loads.
    transform(source: string, id: string) {
      if (!hot || !/[/\\]mobile[/\\]src[/\\]i18n[/\\]translations[/\\][^/\\]+\.json$/.test(id))
        return null;
      const catalog = JSON.stringify(JSON.parse(source) as unknown);
      return { code: `export default JSON.parse(${JSON.stringify(catalog)});`, moduleType: "js" };
    },
    load(id: string) {
      if (!hot) return null;
      const name = /^\0nitro-asset:(nitro_font_[a-f0-9]{64})$/.exec(id)?.[1];
      return name
        ? { code: `export default ${JSON.stringify(name)};`, moduleSideEffects: false }
        : null;
    },
  };
}
