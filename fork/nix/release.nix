# The fork release the server package runs, and the relay connector build.
# A release is built from a commit of main, so its pin lands in a later commit;
# moving it is a change of this file alone.
{
  # Tagged fork-v<version>-<fork commit> (fork-release.yml).
  server = {
    version = "0.1.18-nightly.20261219.6491";
    commit = "8dab5eb";
    sha256 = "35f4c4ab9452e67ea77b49d520bcf74e93ca2615f5b052e498c30960d721fa1e";
  };
  # fork/relay bundled into one file, released as connector-<fork commit>.
  connector = {
    release = "connector-7b12155";
    sha256 = "71f7e3f9b2161a09e6b02b7306b37b7179c8cb007305a620d6c2bab548009b13";
  };
  # Chrome for Testing's headless shell, which T3 would otherwise download
  # on first use of its preview.
  previewBrowser = {
    version = "159.0.8154.112";
    sha256 = "698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802";
  };
}
