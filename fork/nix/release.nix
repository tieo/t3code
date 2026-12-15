# The fork release the server package runs, and the relay connector build.
# A release is built from a commit of main, so its pin lands in a later commit;
# moving it is a change of this file alone.
{
  # Tagged fork-v<version>-<fork commit> (fork-release.yml).
  server = {
    version = "0.1.16-nightly.20261211.6055";
    commit = "7eabb54";
    sha256 = "ea7135e151366c34556b42ec171fb5a655faafc9f73c5181a2116e34eccbfa04";
  };
  # fork/relay bundled into one file, released as connector-<fork commit>.
  connector = {
    release = "connector-1c4da47";
    sha256 = "9fdfa889caf89085df75f422d57c499476d171462de2ac9dd266f0f3868c6164";
  };
  # Chrome for Testing's headless shell, which T3 would otherwise download
  # on first use of its preview.
  previewBrowser = {
    version = "158.0.8127.88";
    sha256 = "63401333cc587645bfaeea7f0c90958b327d249251e23954a47f30112ca23d5b";
  };
}
