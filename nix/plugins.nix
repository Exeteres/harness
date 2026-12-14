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
    inherit (config.programs.harness.workboard) review;
  };
  workshop = config.programs.harness.workshop;
  workshopPlugin = import ../plugins/workshop {
    inherit pkgs;
    inherit (workshop) configFile;
  };
in {
  options.programs.harness.workboard = with lib; {
    enable = mkOption {
      type = types.bool;
      default = true;
    };
    review.autoOpen = mkOption {
      type = types.bool;
      default = false;
    };
    review.autoOpenDirectory = mkOption {
      type = types.nullOr (types.strMatching "/.+");
      default = null;
    };
    review.git = {
      enable = mkOption {
        type = types.bool;
        default = true;
      };
      executable = mkOption {
        type = types.strMatching "/.+";
        default = "${pkgs.git}/bin/git";
      };
      repositories = mkOption {
        type = types.listOf (types.strMatching "/.+");
        default = [];
      };
      base = mkOption {
        type = types.nullOr types.nonEmptyStr;
        default = null;
      };
    };
    review.providers = mkOption {
      default = {};
      type = types.addCheck (types.attrsOf (types.submodule {
        options = {
          command = mkOption {
            type = types.addCheck (types.nonEmptyListOf types.str) (args: head args != "");
            description = "Provider executable and literal arguments. Use runtime references for secrets.";
          };
          timeoutMs = mkOption {
            type = types.ints.between 1 2147483647;
            default = 30000;
          };
          maxOutputBytes = mkOption {
            type = types.ints.positive;
            default = 16777216;
          };
        };
      })) (entries: !(entries ? git) && !(builtins.hasAttr "" entries));
    };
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
          lib.optional config.programs.harness.workboard.enable (toString workboardPlugin)
          ++ lib.optional workshop.enable (toString workshopPlugin)
          ++ lib.optional (!managed) (toString exrPlugin);
      }
      // lib.optionalAttrs hasExrModule {
        exr.package = lib.mkIf managed exrPlugin;
      };
  };
}
