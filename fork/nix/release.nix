# The fork release the server package runs, and the relay connector build.
# A release is built from a commit of main, so its pin lands in a later commit;
# moving it is a change of this file alone.
{
  # Tagged fork-v<version>-<fork commit> (fork-release.yml).
  server = {
    version = "0.1.18-nightly.20261219.6491";
    commit = "be0974f";
    sha256 = "1d497fce590d2a0dd125efe05e5d70f6475f0fd000e98950cfcd80f948fb1861";
  };
  # fork/relay bundled into one file, released as connector-<fork commit>.
  connector = {
    release = "connector-1c4da47";
    sha256 = "9fdfa889caf89085df75f422d57c499476d171462de2ac9dd266f0f3868c6164";
  };
  # Chrome for Testing's headless shell, which T3 would otherwise download
  # on first use of its preview.
  previewBrowser = {
    version = "159.0.8154.112";
    sha256 = "698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802";
  };
}
