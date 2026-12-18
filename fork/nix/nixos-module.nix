# A system-wide T3 Code server, its relay connectors and the Caddy front for
# its public name. The server listens on loopback; clients reach it through
# Caddy, or through the relay worker for hosts whose network allows nothing
# else.
{ config, lib, pkgs, ... }:
let
  cfg = config.services.t3code;
  packages = import ./packages.nix { inherit pkgs; };
  inherit (lib) mkOption mkEnableOption types;
  stateDir = "/var/lib/${cfg.stateDirectoryName}";
  relayDir = "/var/lib/${cfg.relay.stateDirectoryName}";
  t3 = lib.getExe cfg.package;
  connector = lib.getExe cfg.relay.package;
  tool = name: "${cfg.toolsPackage}/bin/${name}";
  uid = toString config.users.users.${cfg.user}.uid;
  serverUnit = "${cfg.serviceName}.service";
  # The hooks reach the server through links in /etc, so a new build of one
  # repoints its link instead of changing the unit: turn end hooks run fresh
  # each turn, and the server starts a guard anew once its link moves. The
  # unit, and so the idle restart, sees only whether a hook is set at all.
  hookLink = name: "/etc/${cfg.serviceName}/${name}";
  hookLinks =
    lib.optionalAttrs (cfg.turnEndHooks != null) { "${cfg.serviceName}/turn-end-hooks".source = cfg.turnEndHooks; }
    // lib.optionalAttrs (cfg.toolCallGuards != null) { "${cfg.serviceName}/tool-call-guards".source = cfg.toolCallGuards; };
  hookEnvironment =
    lib.optional (cfg.turnEndHooks != null) "T3CODE_TURN_END_HOOKS=${hookLink "turn-end-hooks"}"
    ++ lib.optional (cfg.toolCallGuards != null) "T3CODE_PRE_TOOL_GUARDS=${hookLink "tool-call-guards"}";
  relayServiceConfig = {
    User = cfg.user;
    StateDirectory = cfg.relay.stateDirectoryName;
    StateDirectoryMode = "0700";
    Restart = "on-failure";
    RestartSec = 3;
    NoNewPrivileges = true;
  };
  online = {
    wantedBy = [ "multi-user.target" ];
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
  };
  serverIdType = types.strMatching "[a-zA-Z0-9_-]{1,128}";
in
{
  options.services.t3code = {
    enable = mkEnableOption "a T3 Code server for this host";
    user = mkOption {
      type = types.str;
      description = "The user the server and its sessions run as.";
    };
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
    t3SendPackage = mkOption {
      type = types.package;
      default = packages.t3-send;
      description = "t3-send, whose module serves `t3-roster`.";
    };
    serviceName = mkOption {
      type = types.str;
      default = "t3code";
      description = "Name of the server's systemd unit, and the prefix of its idle restart's.";
    };
    stateDirectoryName = mkOption {
      type = types.str;
      default = "t3-code";
      description = "The server's state directory under /var/lib (its base dir).";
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
      type = types.listOf types.package;
      default = [ pkgs.git pkgs.openssh ];
      description = "Packages on the PATH of the server and its sessions.";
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
    turnEndHooks = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Program T3 runs at the end of every provider's turn (T3CODE_TURN_END_HOOKS).";
    };
    toolCallGuards = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Program T3 asks before every provider's tool call (T3CODE_PRE_TOOL_GUARDS).";
    };
    settings = mkOption {
      type = types.attrsOf types.anything;
      default = { };
      example = { linkedEnvironmentsEnabled = true; autoResumeLimitedThreads = true; };
      description = "Top-level values written into the server's settings.json at each start.";
    };
    linkedViews = mkOption {
      type = types.listOf (types.attrsOf types.str);
      default = [ ];
      description = ''
        Pages of this host's own services T3 Code shows beside the threads
        ({id, label, icon, upstream}), written into its settings at each
        start; views added in the app itself stay.
      '';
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
        A deploy leaves the running server alone, since a restart ends every
        session's turn; a timer starts the new build once no run is active.
      '';
    };
    restartMonitor = {
      thread = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "t3code";
        description = ''
          The T3 thread told, once per event, of a restart that held queued
          runs or of a deployed build waiting for idle; null only logs the
          daily counts.
        '';
      };
    };
    userMayRestart = mkOption {
      type = types.bool;
      default = true;
      description = "Whether the user may restart the server from a session inside it, without waiting for idle.";
    };
    cli = mkOption {
      type = types.bool;
      default = true;
      description = "`t3` and `t3-roster` on the system PATH, talking to this server.";
    };

    caddy = {
      enable = mkEnableOption "Caddy in front of the server under its public name";
      domain = mkOption {
        type = types.strMatching "[a-z0-9.-]+";
        description = "The server's public name.";
      };
      package = mkOption {
        type = types.package;
        default = packages.caddy-l4;
        description = "Caddy with the layer4 plugin.";
      };
      httpsListener = mkOption {
        type = types.str;
        default = ":443";
        description = "The Caddy server block address whose listener the layer4 route wraps.";
      };
      originPort = mkOption {
        type = types.port;
        default = 16643;
        description = "Loopback port of the TLS origin the layer4 route forwards the public name to.";
      };
    };

    relay = {
      url = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "wss://relay.example.workers.dev:443";
        description = "The relay worker every connector meets at.";
      };
      package = mkOption {
        type = types.package;
        default = packages.t3-relay-connector;
        description = "The relay connector.";
      };
      stateDirectoryName = mkOption {
        type = types.str;
        default = "t3-relay";
        description = "The connectors' state directory under /var/lib (keys, tokens, host.json).";
      };
      maxStreams = mkOption {
        type = types.ints.positive;
        default = 16;
        description = "Streams one connector carries at once.";
      };
      host = mkOption {
        type = types.bool;
        default = true;
        description = "The host connector configured by <stateDirectory>/host.json, started once that file exists.";
      };
      edges = mkOption {
        default = { };
        description = ''
          T3 servers on other hosts, each published here through an edge
          connector. The edge waits for its admission token in
          <stateDirectory>/<name>.token, the one the host's connector has.
        '';
        type = types.attrsOf (types.submodule {
          options = {
            domain = mkOption {
              type = types.nullOr (types.strMatching "[a-z0-9.-]+");
              default = null;
              description = "A public name Caddy serves the edge under, or null to keep it on loopback.";
            };
            listenPort = mkOption { type = types.port; };
            serverId = mkOption { type = serverIdType; };
            hostPublicKey = mkOption { type = types.str; };
          };
        });
      };
      hostConnectors = mkOption {
        default = { };
        description = ''
          More host connectors for this server, each under its own server id,
          for an edge elsewhere that reaches the server itself on loopback,
          without TLS. Each one's key and admission token are state in
          <stateDirectory>/<name>-host-key.json and <name>-host.token.
        '';
        type = types.attrsOf (types.submodule {
          options.serverId = mkOption { type = serverIdType; };
        });
      };
    };
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    {
      assertions = [{
        assertion = cfg.relay.edges == { } && cfg.relay.hostConnectors == { } || cfg.relay.url != null;
        message = "services.t3code.relay.url is needed for relay edges and host connectors.";
      }];

      environment.etc = hookLinks;

      environment.systemPackages = lib.mkIf cfg.cli [
        (pkgs.symlinkJoin {
          name = "t3-cli";
          paths = [ cfg.package ];
          nativeBuildInputs = [ pkgs.makeBinaryWrapper ];
          postBuild = "wrapProgram $out/bin/t3 --set-default T3CODE_HOME ${stateDir}";
        })
        # Every session (thread) of every project as JSON, which t3-send on
        # other hosts reads over ssh.
        (pkgs.runCommand "t3-roster" { nativeBuildInputs = [ pkgs.makeBinaryWrapper ]; } ''
          makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/t3-roster \
            --add-flags "--no-warnings ${cfg.t3SendPackage}/lib/t3/t3-send.cjs roster" \
            --set-default T3CODE_HOME ${stateDir}
        '')
      ];

      systemd.services.t3-preview-browser = lib.mkIf (cfg.previewBrowser != null) {
        description = "Install T3 Code's sandboxed preview browser for NixOS";
        before = [ serverUnit ];
        requiredBy = [ serverUnit ];
        wantedBy = [ "multi-user.target" ];
        restartIfChanged = true;
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          User = cfg.user;
          StateDirectory = cfg.stateDirectoryName;
          StateDirectoryMode = "0700";
          ExecStart = "${tool "t3-install-preview-browser"} ${cfg.previewBrowser} ${stateDir} ${cfg.previewBrowser.version}";
          NoNewPrivileges = true;
        };
      };

      systemd.services.${cfg.serviceName} = {
        description = "T3 Code server";
        wantedBy = [ "multi-user.target" ];
        inherit (cfg) path;
        serviceConfig = {
          User = cfg.user;
          StateDirectory = cfg.stateDirectoryName;
          StateDirectoryMode = "0700";
          WorkingDirectory = stateDir;
          ExecStartPre = "${tool "t3-settings"} ${stateDir}/userdata/settings.json --linked-views ${pkgs.writeText "t3-linked-views.json" (builtins.toJSON cfg.linkedViews)} --set ${pkgs.writeText "t3-settings.json" (builtins.toJSON cfg.settings)}";
          ExecStart = "${t3} --mode web --host ${cfg.host} --port ${toString cfg.port} --base-dir ${stateDir} --no-browser";
          # No usage events to ingest.t3.codes and no traces to Axiom. The
          # sessions' shells reach the user's own systemd and D-Bus, as a
          # login shell would.
          Environment = [
            "DO_NOT_TRACK=1"
            "T3CODE_OTEL_SDK_DISABLED=1"
            "T3CODE_WEB_PUSH_SUBJECT=${cfg.webPushSubject}"
            "XDG_RUNTIME_DIR=/run/user/${uid}"
            "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus"
          ] ++ hookEnvironment ++ lib.mapAttrsToList (k: v: "${k}=${v}") cfg.environment;
          Restart = "on-failure";
          RestartSec = 3;
          # The server ends with 130 when systemd stops it, as at every
          # planned restart; that is a clean stop, not a failure.
          SuccessExitStatus = [ 130 ];
          NoNewPrivileges = true;
        };
        restartIfChanged = !cfg.restartWhenIdle;
      };

      # `systemctl restart --no-block <unit>` from a session moves the server
      # onto its deployed build at once; the idle restart can wait long on a
      # busy server.
      security.polkit.extraConfig = lib.mkIf cfg.userMayRestart ''
        polkit.addRule(function (action, subject) {
          if (action.id == "org.freedesktop.systemd1.manage-units" &&
              action.lookup("unit") == "${serverUnit}" &&
              action.lookup("verb") == "restart" &&
              subject.user == "${cfg.user}") {
            return polkit.Result.YES;
          }
        });
      '';

      systemd.services."${cfg.serviceName}-restart-when-idle" = lib.mkIf cfg.restartWhenIdle {
        description = "Restart T3 Code onto its deployed build once no session runs";
        serviceConfig = {
          Type = "oneshot";
          ExecStart = "${tool "t3-restart-when-idle"} ${t3} ${stateDir}/userdata/statev2.sqlite ${serverUnit}${lib.concatMapStrings (e: " --env ${e}") hookEnvironment}${lib.optionalString (cfg.restartAfterMinutes != null) " --restart-after ${toString cfg.restartAfterMinutes}"}";
        };
      };
      systemd.timers."${cfg.serviceName}-restart-when-idle" = lib.mkIf cfg.restartWhenIdle {
        wantedBy = [ "timers.target" ];
        timerConfig = { OnBootSec = "2min"; OnUnitActiveSec = "1min"; };
      };

      # Restarts per day and the queues they held, read from the journal and
      # the event log; tells restartMonitor.thread of new ones.
      systemd.services."${cfg.serviceName}-restart-monitor" = {
        description = "Count T3 Code restarts and the queues they held";
        environment.T3CODE_HOME = stateDir;
        serviceConfig = {
          Type = "oneshot";
          User = cfg.user;
          SupplementaryGroups = [ "systemd-journal" ];
          StateDirectory = "${cfg.serviceName}-restart-monitor";
          ExecStart = "${tool "t3-restart-monitor"} --db ${stateDir}/userdata/statev2.sqlite --unit ${serverUnit} --state /var/lib/${cfg.serviceName}-restart-monitor/state.json --mark /run/${cfg.serviceName}-restart-pending --send ${lib.getExe cfg.t3SendPackage}${lib.optionalString (cfg.restartMonitor.thread != null) " --thread ${lib.escapeShellArg cfg.restartMonitor.thread}"}";
          Nice = 10;
          IOSchedulingClass = "idle";
        };
      };
      systemd.timers."${cfg.serviceName}-restart-monitor" = {
        wantedBy = [ "timers.target" ];
        timerConfig = { OnBootSec = "5min"; OnUnitActiveSec = "5min"; };
      };
    }

    (lib.mkIf cfg.caddy.enable (lib.mkMerge [ {
      services.caddy.package = lib.mkForce cfg.caddy.package;
      services.caddy.globalConfig = lib.mkAfter ''
        servers ${cfg.caddy.httpsListener} {
          protocols h1 h2
          listener_wrappers {
            layer4 {
              # Straight to the origin on this host rather than through the
              # relay, which is slower by orders of magnitude for large files.
              @t3 tls sni ${cfg.caddy.domain}
              route @t3 {
                proxy 127.0.0.1:${toString cfg.caddy.originPort}
              }
            }
            tls
          }
        }
      '';
      services.caddy.virtualHosts."https://${cfg.caddy.domain}:${toString cfg.caddy.originPort}" = {
        listenAddresses = [ "127.0.0.1" ];
        extraConfig = ''
          reverse_proxy 127.0.0.1:${toString cfg.port} {
            header_up X-Forwarded-Port 443
          }
        '';
      };
    } {
      # The other hosts' servers sign their clients in themselves.
      services.caddy.virtualHosts = lib.mapAttrs' (_: edge: lib.nameValuePair edge.domain {
        extraConfig = "reverse_proxy 127.0.0.1:${toString edge.listenPort}";
      }) (lib.filterAttrs (_: edge: edge.domain != null) cfg.relay.edges);
    } ]))

    (lib.mkIf cfg.relay.host {
      systemd.services.t3-relay-host = online // {
        description = "T3 Code relay host connector";
        unitConfig.ConditionPathExists = "${relayDir}/host.json";
        serviceConfig = relayServiceConfig // {
          ExecStart = "${connector} host ${relayDir}/host.json";
        };
      };
    })

    {
      systemd.services = lib.mapAttrs' (name: host: lib.nameValuePair "t3-relay-host-${name}" (online // {
        description = "T3 Code relay host connector for ${name}";
        after = [ "network-online.target" serverUnit ];
        unitConfig.ConditionPathExists = [ "${relayDir}/${name}-host.token" "${relayDir}/${name}-host-key.json" ];
        serviceConfig = relayServiceConfig // {
          # Straight to the server on loopback, without TLS: the edge's
          # browser opens it at localhost.
          ExecStart = "${connector} host ${pkgs.writeText "t3-relay-host-${name}.json" (builtins.toJSON {
            relayUrl = cfg.relay.url;
            inherit (host) serverId;
            originPort = cfg.port;
            tokenFile = "${relayDir}/${name}-host.token";
            keyFile = "${relayDir}/${name}-host-key.json";
            inherit (cfg.relay) maxStreams;
          })}";
        };
      })) cfg.relay.hostConnectors;
    }

    {
      systemd.services = lib.mapAttrs' (name: edge: lib.nameValuePair "t3-relay-edge-${name}" (online // {
        description = "T3 Code relay edge to ${name}";
        unitConfig.ConditionPathExists = "${relayDir}/${name}.token";
        serviceConfig = relayServiceConfig // {
          ExecStart = "${connector} edge ${pkgs.writeText "t3-relay-edge-${name}.json" (builtins.toJSON {
            relayUrl = cfg.relay.url;
            inherit (edge) serverId hostPublicKey listenPort;
            tokenFile = "${relayDir}/${name}.token";
            inherit (cfg.relay) maxStreams;
          })}";
        };
      })) cfg.relay.edges;
    }
  ]);
}
