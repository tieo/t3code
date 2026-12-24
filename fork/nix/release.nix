# The fork release the server package runs, and the relay connector build.
# A release is built from a commit of main, so its pin lands in a later commit;
# moving it is a change of this file alone.
{
  # Tagged fork-v<version>-<fork commit> (fork-release.yml).
  server = {
    version = "0.1.16-nightly.20261211.6055";
    commit = "3ea4ee0";
    sha256 = "96cf2e62acaed8f81fd4be4a2d4f27c1079c80fe348801899a63d2f4fede3596";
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
