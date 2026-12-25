# The fork release the server package runs, and the relay connector build.
# A release is built from a commit of main, so its pin lands in a later commit;
# moving it is a change of this file alone.
{
  # Tagged fork-v<version>-<fork commit> (fork-release.yml).
  server = {
    version = "0.1.18-nightly.20261219.6491";
    commit = "03af318";
    sha256 = "fb3edfbc45245a80a3acdea383f3bf752f67d7ec5de8b1cda2e469c4c0d0d4ef";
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
