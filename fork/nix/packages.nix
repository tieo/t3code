# The packages a host needs to run the fork: the server from its release
# archive, pinned by hash in release.nix, and the tools beside it.
{ pkgs }:
let
  inherit (pkgs) lib;
  release = import ./release.nix;
  connectorFile = pkgs.fetchurl {
    url = "https://github.com/tieo/t3code/releases/download/${release.connector.release}/t3-relay-connector.mjs";
    inherit (release.connector) sha256;
  };
  tools = lib.fileset.toSource {
    root = ../tools;
    fileset = lib.fileset.fileFilter (f: !(lib.hasSuffix ".test.cjs" f.name)) ../tools;
  };
  nodeTool = name: "makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/${name} --add-flags ${tools}/${name}.cjs";
  pythonTool = name: "makeWrapper ${pkgs.python3}/bin/python3 $out/bin/${name} --add-flags ${tools}/${name}.py";
in
{
  t3-server = pkgs.stdenv.mkDerivation rec {
    pname = "t3-server";
    inherit (release.server) version;
    src = pkgs.fetchurl {
      url = "https://github.com/tieo/t3code/releases/download/fork-v${version}-${release.server.commit}/t3-${version}-linux-x64.tar.gz";
      inherit (release.server) sha256;
    };
    nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.makeBinaryWrapper ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.vulkan-loader ];
    dontBuild = true;
    dontStrip = true;
    meta = {
      mainProgram = "t3";
      platforms = [ "x86_64-linux" ];
    };
    installPhase = ''
      mkdir -p $out/libexec/t3 $out/bin
      cp -r . $out/libexec/t3/
      rm -rf $out/libexec/t3/node_modules/@yuuang/ffi-rs-linux-x64-musl \
        $out/libexec/t3/node_modules/@koromix/koffi-linux-x64/musl_x64
      makeWrapper $out/libexec/t3/t3 $out/bin/t3
    '';
  };

  t3-preview-browser = pkgs.stdenv.mkDerivation rec {
    pname = "t3-preview-browser";
    inherit (release.previewBrowser) version;
    src = pkgs.fetchurl {
      url = "https://storage.googleapis.com/chrome-for-testing-public/${version}/linux64/chrome-headless-shell-linux64.zip";
      inherit (release.previewBrowser) sha256;
    };
    nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
    buildInputs = with pkgs; [
      alsa-lib at-spi2-core dbus expat glib libdrm libgbm libxkbcommon
      libx11 libxcb libxcomposite libxdamage libxext libxfixes libxrandr
      nspr nss stdenv.cc.cc.lib systemd
    ];
    dontBuild = true;
    dontStrip = true;
    meta.platforms = [ "x86_64-linux" ];
    installPhase = ''
      mkdir -p "$out"
      cp -r . "$out/"
      addAutoPatchelfSearchPath "$out"
    '';
  };

  t3-relay-connector = pkgs.runCommand "t3-relay-connector" {
    nativeBuildInputs = [ pkgs.makeBinaryWrapper ];
    meta.mainProgram = "t3-relay-connector";
  } ''
    makeWrapper ${pkgs.nodejs}/bin/node $out/bin/t3-relay-connector \
      --prefix PATH : ${pkgs.nodejs}/bin \
      --add-flags ${connectorFile}
  '';

  # Caddy with the layer4 plugin, which routes the server's public name by TLS
  # SNI to the origin before Caddy's own TLS (nixos-module.nix).
  caddy-l4 = pkgs.caddy.withPlugins {
    plugins = [ "github.com/caddy-dns/cloudflare@v0.2.3" "github.com/mholt/caddy-l4@v0.1.3" ];
    hash = "sha256-BxqBO50SfYc3yn02uNuvAKfph2+UTFZ0zXfqt8xinBQ=";
  };

  t3-send = pkgs.callPackage ./t3-send.nix { inherit tools; };

  # The settings sync and service helpers the modules run, each one command.
  t3-tools = pkgs.runCommand "t3-tools" { nativeBuildInputs = [ pkgs.makeBinaryWrapper ]; } ''
    ${lib.concatMapStringsSep "\n" nodeTool [
      "t3-settings"
      "t3-provider-binaries"
      "t3-instruction-files"
      "t3-mcp-servers"
      "t3-restart-monitor"
    ]}
    ${lib.concatMapStringsSep "\n" pythonTool [
      "t3-restart-when-idle"
      "t3-install-preview-browser"
    ]}
  '';
}
