exrPlugin: {
  config,
  lib,
  options,
  pkgs,
  ...
}: let
  hasExrModule = options.programs.opencode ? exr;
  managed = hasExrModule && config.programs.opencode.exr.enable;
  workboardPlugin = import ../plugins/workboard {
    inherit pkgs;
    inherit (config.programs.harness.workboard) providerArgv;
  };
  workshop = config.programs.harness.workshop;
  workshopPlugin = import ../plugins/workshop {
    inherit pkgs;
    inherit (workshop) configFile;
  };
in {
  options.programs.harness.workboard.providerArgv = lib.mkOption {
    type = lib.types.listOf lib.types.str;
    default = [];
    description = "External Workboard provider executable and arguments, without a shell. Empty selects Git. Use runtime references for secrets.";
  };

  options.programs.harness.workshop = {
    enable = lib.mkEnableOption "the Workshop plugin and its tools";
    configFile = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "/.+");
      default = null;
      description = "Absolute runtime path to the Workshop controller JSON. Falls back to WORKSHOP_CONFIG.";
    };
  };

  config = lib.mkIf config.programs.harness.enable {
    home.packages = lib.mkIf workshop.enable (with pkgs; [yandex-cloud git openssh rsync scrcpy util-linux coreutils]);
    programs.opencode =
      {
        settings.plugins =
          [(toString workboardPlugin)]
          ++ lib.optional workshop.enable (toString workshopPlugin)
          ++ lib.optional (!managed) (toString exrPlugin);
      }
      // lib.optionalAttrs hasExrModule {
        exr.package = lib.mkIf managed exrPlugin;
      };
  };
}
