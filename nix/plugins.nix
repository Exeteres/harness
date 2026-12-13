exrPlugin: {
  config,
  lib,
  options,
  pkgs,
  ...
}: let
  hasExrModule = options.programs.opencode ? exr;
  managed = hasExrModule && config.programs.opencode.exr.enable;
  workshop = import ../plugins/workshop {
    inherit pkgs;
    inherit (config.programs.harness.workshop) configFile;
  };
in {
  options.programs.harness.workshop.configFile = lib.mkOption {
    type = lib.types.nullOr (lib.types.strMatching "/.+");
    default = null;
    description = "Absolute runtime path to the Workshop controller JSON. Falls back to WORKSHOP_CONFIG.";
  };

  config = lib.mkIf config.programs.harness.enable {
    home.packages = with pkgs; [yandex-cloud git openssh rsync scrcpy util-linux coreutils];
    programs.opencode =
      {
        settings.plugins = [(toString workshop)] ++ lib.optional (!managed) (toString exrPlugin);
      }
      // lib.optionalAttrs hasExrModule {
        exr.package = lib.mkIf managed exrPlugin;
      };
  };
}
