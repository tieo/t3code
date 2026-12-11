const { withAppBuildGradle } = require("expo/config-plugins");

// Expo's template signs release builds with the public debug key. A fork build that must update the
// installed app in place signs with its own key, read from the environment when Gradle runs so
// neither the keystore nor its passwords enter the generated project.
const SIGNING_CONFIG = `
        release {
            storeFile file(System.getenv("T3CODE_ANDROID_KEYSTORE"))
            storePassword System.getenv("T3CODE_ANDROID_KEYSTORE_PASSWORD")
            keyAlias System.getenv("T3CODE_ANDROID_KEY_ALIAS")
            keyPassword System.getenv("T3CODE_ANDROID_KEYSTORE_PASSWORD")
        }`;

module.exports = function withAndroidReleaseSigning(config) {
  if (!process.env.T3CODE_ANDROID_KEYSTORE) return config;
  return withAppBuildGradle(config, (nextConfig) => {
    const source = nextConfig.modResults.contents;
    const signing = source.replace(
      /(signingConfigs\s*\{[\s\S]*?\n {4}\})/,
      (block) => block.replace(/\n {4}\}$/, `${SIGNING_CONFIG}\n    }`),
    );
    const release = signing.replace(
      /(release\s*\{[^}]*?)signingConfig signingConfigs\.debug/,
      "$1signingConfig signingConfigs.release",
    );
    if (release === source || !release.includes("signingConfigs.release")) {
      throw new Error("withAndroidReleaseSigning: app/build.gradle no longer matches the template.");
    }
    nextConfig.modResults.contents = release;
    return nextConfig;
  });
};
