# A T3 Code server of the user's own, its relay host connector, and the sync
# of declared instruction files and MCP servers into T3 servers' settings.
# The server listens on loopback; the relay connector dials out to the relay
# worker, so no port opens on the host.
{ config, lib, pkgs, ... }:
let
  cfg = config.services.t3code;
  packages = import ./packages.nix { inherit pkgs; };
  inherit (lib) mkOption mkEnableOption types;
  stateDir = "${config.xdg.stateHome}/${cfg.stateDirectoryName}";
  settingsFile = "${stateDir}/userdata/settings.json";
  t3 = lib.getExe cfg.package;
  tool = name: "${cfg.toolsPackage}/bin/${name}";
  sync = cfg.settingsSync;
in
{
  options.services.t3code = {
    enable = mkEnableOption "the user's own T3 Code server";
    package = mkOption {
      type = types.package;
      default = packages.t3-server;
      description = "The T3 Code server.";
    };
    toolsPackage = mkOption {
      type = types.package;
      default = packages.t3-tools;
      description = "The settings and service helpers (t3-tools).";
    };
    serviceName = mkOption {
      type = types.str;
      default = "t3code";
      description = "Name of the server's user unit, and the prefix of its idle restart's.";
    };
    stateDirectoryName = mkOption {
      type = types.str;
      default = "t3code";
      description = "The server's state directory under $XDG_STATE_HOME (its base dir).";
    };
    host = mkOption {
      type = types.str;
      default = "127.0.0.1";
      description = "Address the server listens on.";
    };
    port = mkOption {
      type = types.port;
      default = 16644;
      description = "Port the server listens on.";
    };
    path = mkOption {
      type = types.listOf types.str;
      default = [ "${config.home.profileDirectory}/bin" "/run/wrappers/bin" "/run/current-system/sw/bin" ];
      description = "The server's PATH, which its sessions inherit.";
    };
    webPushSubject = mkOption {
      type = types.str;
      default = "https://github.com/tieo/t3code";
      description = "The contact push services see in Web Push's VAPID token.";
    };
    environment = mkOption {
      type = types.attrsOf types.str;
      default = { };
      description = "More environment for the server.";
    };
    providerBinaries = mkOption {
      type = types.attrsOf types.str;
      default = { };
      example = { claudeAgent = "/usr/bin/claude"; };
      description = "Absolute program paths T3's default provider instances run, by instance id.";
    };
    settings = mkOption {
      type = types.attrsOf types.anything;
      default = { };
      example = { linkedEnvironmentsEnabled = true; autoResumeLimitedThreads = true; };
      description = "Top-level values written into the server's settings.json at each start.";
    };
    extraExecStartPre = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = "More commands run before the server starts, after the provider binaries are set.";
    };
    previewBrowser = mkOption {
      type = types.nullOr types.package;
      default = packages.t3-preview-browser;
      description = "The preview browser installed into the state directory, or null to let T3 download it.";
    };
    restartAfterMinutes = mkOption {
      type = types.nullOr types.ints.positive;
      default = null;
      description = ''
        Minutes a deployed build waits for idle before the server restarts
        anyway; null waits for idle however long. Set it only where a restart
        holds no thread's queue.
      '';
    };
    restartWhenIdle = mkOption {
      type = types.bool;
      default = true;
      description = ''
        An activation leaves the running server alone, since a restart ends
        every session's turn; a timer starts the new build once no run is
        active.
      '';
    };

    relay = {
      serverId = mkOption {
        type = types.nullOr (types.strMatching "[a-zA-Z0-9_-]{1,128}");
        default = null;
        description = ''
          The server id this host's relay connector serves under, or null for
          no connector. Its secret key and admission token are state in
          relay.stateDir (host-key.json, token).
        '';
      };
      url = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "wss://relay.example.workers.dev:443";
        description = "The relay worker the connector meets its edge at.";
      };
      stateDir = mkOption {
        type = types.str;
        default = "${config.xdg.configHome}/t3-relay";
        description = "Where the connector's key and admission token are.";
      };
      package = mkOption {
        type = types.package;
        default = packages.t3-relay-connector;
        description = "The relay connector.";
      };
      maxStreams = mkOption {
        type = types.ints.positive;
        default = 16;
        description = "Streams the connector carries at once.";
      };
    };

    settingsSync = {
      stateDirs = mkOption {
        type = types.listOf types.str;
        default = lib.optional cfg.enable stateDir;
        defaultText = lib.literalExpression ''[ "''${config.xdg.stateHome}/t3code" ] when services.t3code.enable'';
        description = ''
          T3 servers' state directories whose settings.json each activation
          brings in line; one missing or not writable by the user is skipped.
        '';
      };
      instructionFiles = mkOption {
        type = types.listOf (types.strMatching "/.*");
        default = [ ];
        description = "Absolute paths of the instruction files every provider T3 runs reads (agentInstructionFiles).";
      };
      mcpServers = {
        file = mkOption {
          type = types.nullOr types.path;
          default = null;
          description = ''
            JSON object of MCP servers ({name: {type: "stdio"|"http", ...}}) every
            provider T3 runs receives; %h in it stands for the home directory.
            Servers added in the app itself stay.
          '';
        };
        authFile = mkOption {
          type = types.nullOr types.str;
          default = null;
          description = "File whose content goes as Basic Authorization to the HTTP servers under authBase.";
        };
        authBase = mkOption {
          type = types.str;
          default = "";
          description = "URL prefix of the HTTP servers that get authFile's login.";
        };
      };
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      assertions = [{
        assertion = cfg.relay.serverId == null || cfg.relay.url != null;
        message = "services.t3code.relay.url is needed for the relay connector.";
      }];

      systemd.user.services.${cfg.serviceName} = {
        Unit = {
          Description = "T3 Code server on http://localhost:${toString cfg.port}";
          # Activation never restarts it: that ends every session's turn.
          X-SwitchMethod = lib.mkIf cfg.restartWhenIdle "keep-old";
        };
        Service = {
          StateDirectory = cfg.stateDirectoryName;
          StateDirectoryMode = "0700";
          WorkingDirectory = stateDir;
          # No usage events to ingest.t3.codes and no traces to Axiom.
          Environment = [
            "DO_NOT_TRACK=1"
            "T3CODE_OTEL_SDK_DISABLED=1"
            "T3CODE_WEB_PUSH_SUBJECT=${cfg.webPushSubject}"
            "PATH=${lib.concatStringsSep ":" cfg.path}"
          ] ++ lib.mapAttrsToList (k: v: "${k}=${v}") cfg.environment;
          ExecStartPre =
            lib.optional (cfg.previewBrowser != null)
              "${tool "t3-install-preview-browser"} ${cfg.previewBrowser} ${stateDir} ${cfg.previewBrowser.version}"
            ++ lib.optional (cfg.providerBinaries != { })
              "${tool "t3-provider-binaries"} ${settingsFile} ${lib.concatStringsSep " " (lib.mapAttrsToList (id: bin: "${id}=${bin}") cfg.providerBinaries)}"
            ++ cfg.extraExecStartPre
            ++ lib.optional (cfg.settings != { })
              "${tool "t3-settings"} ${settingsFile} --set ${pkgs.writeText "t3-settings.json" (builtins.toJSON cfg.settings)}";
          ExecStart = "${t3} --mode web --host ${cfg.host} --port ${toString cfg.port} --base-dir ${stateDir} --no-browser";
          # The server ends with 130 when systemd stops it, as at every
          # planned restart; that is a clean stop, not a failure.
          SuccessExitStatus = [ 130 ];
          Restart = "on-failure";
          RestartSec = 3;
          # A session's build the kernel kills for memory is that session's
          # failure, not every session's.
          OOMPolicy = "continue";
        };
        Install.WantedBy = [ "default.target" ];
      };

      systemd.user.services.t3-relay-host = lib.mkIf (cfg.relay.serverId != null) {
        Unit = {
          Description = "T3 Code relay connector, host side";
          After = [ "${cfg.serviceName}.service" ];
          ConditionPathExists = [ "${cfg.relay.stateDir}/token" "${cfg.relay.stateDir}/host-key.json" ];
        };
        Service = {
          ExecStart = "${lib.getExe cfg.relay.package} host ${pkgs.writeText "t3-relay-host.json" (builtins.toJSON {
            relayUrl = cfg.relay.url;
            inherit (cfg.relay) serverId maxStreams;
            originPort = cfg.port;
            tokenFile = "${cfg.relay.stateDir}/token";
            keyFile = "${cfg.relay.stateDir}/host-key.json";
          })}";
          Restart = "always";
          RestartSec = 5;
        };
        Install.WantedBy = [ "default.target" ];
      };

      systemd.user.services."${cfg.serviceName}-restart-when-idle" = lib.mkIf cfg.restartWhenIdle {
        Unit.Description = "Restart T3 Code onto its deployed build once no session runs";
        Service = {
          Type = "oneshot";
          ExecStart = "${tool "t3-restart-when-idle"} ${t3} ${stateDir}/userdata/statev2.sqlite ${cfg.serviceName}.service --user${lib.optionalString (cfg.restartAfterMinutes != null) " --restart-after ${toString cfg.restartAfterMinutes}"}";
        };
      };
      systemd.user.timers."${cfg.serviceName}-restart-when-idle" = lib.mkIf cfg.restartWhenIdle {
        Unit.Description = "Check every minute whether T3 Code can move to its deployed build";
        Timer = { OnBootSec = "2min"; OnUnitActiveSec = "1min"; };
        Install.WantedBy = [ "timers.target" ];
      };
    })

    # Activation is where home-manager writes files, and T3 watches
    # settings.json live, so a switch applies at once.
    (lib.mkIf (sync.stateDirs != [ ] && (sync.instructionFiles != [ ] || sync.mcpServers.file != null)) {
      home.activation.t3SettingsSync = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        if [ -z "''${DRY_RUN:-}" ]; then
          for t3dir in ${lib.escapeShellArgs sync.stateDirs}; do
            if [ -d "$t3dir" ] && [ -w "$t3dir" ]; then
              ${lib.optionalString (sync.instructionFiles != [ ]) ''
                ${tool "t3-instruction-files"} "$t3dir/userdata/settings.json" ${lib.escapeShellArgs sync.instructionFiles}
              ''}
              ${lib.optionalString (sync.mcpServers.file != null) ''
                ${tool "t3-mcp-servers"} "$t3dir/userdata/settings.json" \
                  --servers ${sync.mcpServers.file} \
                  ${lib.optionalString (sync.mcpServers.authFile != null) "--auth-file ${lib.escapeShellArg sync.mcpServers.authFile}"} \
                  --auth-base ${lib.escapeShellArg sync.mcpServers.authBase} \
                  --home "$HOME"
              ''}
            fi
          done
        fi
      '';
    })
  ];
}
