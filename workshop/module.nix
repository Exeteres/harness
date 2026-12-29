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
    endpoint = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "https://[a-z0-9.-]+/workshop/v1");
      default = null;
      description = "Workshop HTTPS API and ID token audience.";
    };
    operatorAccount = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "[a-z0-9]+");
      default = null;
      description = "YC service account used only for Workshop ID tokens.";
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
        inherit (cfg) configFile ycPackage endpoint operatorAccount;
      })
    ];
    programs.harness.settings.instructions = ["${guidance}/workshop/guidance.md"];
  };
}
