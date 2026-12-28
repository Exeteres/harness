cli: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.harness;
  # Both entry points can start the service. Give them the same tool PATH.
  serviceCli = pkgs.symlinkJoin {
    name = "harness-opencode-${cli.version}";
    inherit (cli) meta version;
    paths = [cli];
    nativeBuildInputs = [pkgs.makeWrapper];
    postBuild = ''
      wrapProgram $out/bin/opencode --suffix PATH : ${lib.escapeShellArg (lib.makeBinPath cfg.extraPackages)}
    '';
  };
in {
  options.programs.harness = {
    settings = lib.mkOption {
      type = (pkgs.formats.json {}).type;
      default = {};
      description = "Additional global OpenCode V2 settings. Use runtime references for secrets.";
    };
    extraPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [pkgs.wl-clipboard];
      description = "Additional tools on the OpenCode executable's PATH.";
    };
  };

  config = lib.mkIf cfg.enable {
    programs.harness.settings.agents.explore.model = lib.mkDefault "exetrouter/gpt-6-luna";
    programs.harness.settings.agents.general.model = lib.mkDefault "exetrouter/gpt-6.2-sol";
    programs.harness.settings.agents.complex = {
      description = "Handles complex implementation and review tasks when general needs stronger reasoning.";
      mode = "subagent";
      model = "exetrouter/gpt-6.3-astra";
      permissions = [
        {
          action = "*";
          resource = "*";
          effect = "allow";
        }
        {
          action = "read";
          resource = "*.env";
          effect = "ask";
        }
        {
          action = "read";
          resource = "*.env.*";
          effect = "ask";
        }
        {
          action = "read";
          resource = "*.env.example";
          effect = "allow";
        }
        {
          action = "question";
          resource = "*";
          effect = "deny";
        }
        {
          action = "subagent";
          resource = "*";
          effect = "deny";
        }
        {
          action = "rune_*";
          resource = "*";
          effect = "deny";
        }
        {
          action = "browser";
          resource = "*";
          effect = "deny";
        }
        {
          action = "skill";
          resource = "browser";
          effect = "deny";
        }
      ];
    };
    programs.opencode = {
      enable = true;
      package =
        if cfg.extraPackages == []
        then cli
        else serviceCli;
      settings = {"$schema" = "https://opencode.ai/config.json";} // cfg.settings;
    };
  };
}
