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
