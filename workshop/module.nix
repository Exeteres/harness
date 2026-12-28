{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.harness.workshop;
  guidance = pkgs.writeTextDir "workshop/guidance.md" (builtins.readFile ./guidance.md);
in {
  options.programs.harness.workshop = {
    enable = lib.mkEnableOption "the Workshop client and agent instructions";
    requestBucket = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "[a-z0-9-]+");
      default = null;
      description = "Private IAM-only Workshop request bucket.";
    };
    configFile = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "/.+");
      default = null;
      description = "Absolute runtime JSON path. Defaults to WORKSHOP_CONFIG or ~/.config/workshop/config.json.";
    };
    ycPackage = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = pkgs.yandex-cloud;
      defaultText = lib.literalExpression "pkgs.yandex-cloud";
      description = "Yandex Cloud CLI package. Set to null to use yc on the user's PATH.";
    };
  };
  config = lib.mkIf (config.programs.harness.enable && cfg.enable) {
    home.packages = [
      (import ./package.nix {
        inherit pkgs;
        inherit (cfg) configFile ycPackage requestBucket;
      })
    ];
    programs.harness.settings.instructions = ["${guidance}/workshop/guidance.md"];
  };
}
