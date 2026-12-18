# t3-send: finds a session's T3 Code thread by its title and hands it a
# message, on the T3 host directly and over ssh elsewhere. Scripts that load
# it as a module require $out/lib/t3/t3-send.cjs.
#
# defaultHost is the host whose T3 server the sessions are on ("local": this
# host's own), defaultHome that server's state directory there; T3_HOST and
# T3CODE_HOME override them at run time.
{
  lib,
  runCommand,
  makeBinaryWrapper,
  nodejs_22,
  openssh,
  tools,
  defaultHost ? "local",
  defaultHome ? "/var/lib/t3-code",
}:
runCommand "t3-send" {
  nativeBuildInputs = [ makeBinaryWrapper ];
  meta.mainProgram = "t3-send";
} ''
  mkdir -p $out/lib/t3
  substitute ${tools}/t3-send.cjs $out/lib/t3/t3-send.cjs \
    --replace-fail 'const DEFAULT_HOST = "local";' ${lib.escapeShellArg "const DEFAULT_HOST = ${builtins.toJSON defaultHost};"} \
    --replace-fail 'const DEFAULT_HOME = "/var/lib/t3-code";' ${lib.escapeShellArg "const DEFAULT_HOME = ${builtins.toJSON defaultHome};"}
  makeWrapper ${nodejs_22}/bin/node $out/bin/t3-send \
    --add-flags "--no-warnings $out/lib/t3/t3-send.cjs" \
    --suffix PATH : ${lib.makeBinPath [ openssh ]}:/run/current-system/sw/bin
''
